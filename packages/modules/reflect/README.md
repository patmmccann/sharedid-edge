# @sharedid-edge/module-reflect

The `reflect` module for [SharedID Edge](../../../README.md): it keeps other first-party cookies on your site durable, the way SharedID Edge keeps `_pubcid` durable.

Scripts on your pages write first-party cookies with `document.cookie`, such as Prebid.js's Unified ID (`pbjs-unifiedid`) or Google's `_ga`. Safari caps cookies written by script at 7 days. The worker already sees those cookies on every request to `/_sid/*` on your site. With this module, each call to `/_sid/sync` (which Prebid.js makes on page views, with no extra page code) or `/_sid/v1` sets them again in a `Set-Cookie` header with the **same value** and a **new expiry**. They become server-set cookies, which Safari doesn't cap the same way, and their lifetime is refreshed on each visit.

Cookies you mark `restore` are also saved in one `HttpOnly` cookie the worker owns, the **keeper**. When Safari has deleted one of them (a visitor who didn't come back for 7 days), the next call sets it again from the keeper. It's what the worker's `_pubcid_sv` recovery copy does for `_pubcid`. If the page's script has already written a new value by then, [`prefer`](#which-value-wins-prefer) decides whether the new value or the saved one is kept.

The module never changes, returns or logs the values. It only sets cookies, and only when the worker would be allowed to store the SharedID itself.

## Contents

- [Turning it on](#turning-it-on)
- [What it does](#what-it-does)
- [Match the original cookie's attributes](#match-the-original-cookies-attributes)
- [Walkthrough: make your Prebid.js user IDs sticky](#walkthrough-make-your-prebidjs-user-ids-sticky)
- [Make Prebid.js's Unified ID sticky and server-set](#make-prebidjss-unified-id-sticky-and-server-set)
- [Make LiveIntent's first-party ID sticky](#make-liveintents-first-party-id-sticky)
- [Make Lotame's Panorama ID sticky](#make-lotames-panorama-id-sticky)
- [Make Criteo's ID sticky](#make-criteos-id-sticky)
- [Make Teads' ID sticky](#make-teads-id-sticky)
- [Duplicates](#duplicates)
- [Restore Google Analytics and Ads cookies after Safari deletes them (`_ga`, `_gcl_aw`, `_gcl_au`)](#restore-google-analytics-and-ads-cookies-after-safari-deletes-them-_ga-_gcl_aw-_gcl_au)
- [The keeper cookie](#the-keeper-cookie)
- [Which value wins: `prefer`](#which-value-wins-prefer)
- [Response](#response)
- [Consent and opt-out](#consent-and-opt-out)
- [Vendor opt-out markers](#vendor-opt-out-markers)
- [Settings](#settings)
- [When it runs: `/_sid/sync` and `/_sid/v1`](#when-it-runs-_sidsync-and-_sidv1)
- [Using it in code](#using-it-in-code)
- [Troubleshooting](#troubleshooting)

## Turning it on

The module is built into the Cloudflare Worker, the Node.js server and the AWS Lambda adapter. It does nothing until you list it in `SID_MODULES` and name the cookies to reflect.

1. **Find out how each cookie is set now.** In your browser's developer tools (Application, then Cookies), note each cookie's name and its **Domain** column, and whether **HttpOnly** is ticked. A Domain starting with a dot, such as `.example.com`, means it was set for the whole site; one without a dot, such as `www.example.com`, means host-only. See [Match the original cookie's attributes](#match-the-original-cookies-attributes) for why this matters.

2. **Enable the module and list the cookies**, in `packages/adapters/cloudflare/wrangler.jsonc`:

   ```jsonc
   "vars": {
     "SID_MODULES": "reflect",                // or e.g. "ip,reflect"
     "SID_MODULE_CONFIG": "{\"reflect\":{\"cookies\":[{\"name\":\"pbjs-unifiedid\",\"maxAgeDays\":365,\"domain\":\"host-only\"}]}}"
   }
   ```

   The same JSON, readable:

   ```json
   {
     "reflect": {
       "cookies": [
         { "name": "pbjs-unifiedid", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false }
       ]
     }
   }
   ```

   With the Node.js server, set the `SID_MODULES` and `SID_MODULE_CONFIG` environment variables to the same values.

3. **Deploy** (`npm exec -w @sharedid-edge/cloudflare -- wrangler deploy`), then check with a cookie in the request:

   ```sh
   curl -si https://www.example.com/_sid/v1 -H 'Cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D' | grep -i '^set-cookie: pbjs-unifiedid'
   # set-cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
   curl -s https://www.example.com/_sid/v1 | jq .ext.modules.reflect
   # { "ms": 0, "status": "empty" }
   curl -si https://www.example.com/_sid/sync -H 'Cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D' | grep -i '^x-sharedid-modules\|^set-cookie: pbjs-unifiedid'
   # x-sharedid-modules: reflect=empty
   # set-cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
   ```

4. **On the page,** nothing more, if Prebid.js already calls `/_sid/sync` (its `pixelUrl`, with `extend: true`): that call runs the module. Without it, call `/_sid/v1` once per page view, after the scripts that write the cookies have run. See [When it runs](#when-it-runs-_sidsync-and-_sidv1).

## What it does

On each `/_sid/sync` or `/_sid/v1` request, for each configured cookie, in the order listed:

| Situation | Cookie |
| --- | --- |
| The request carries the cookie, it has `restore`, the keeper has a value for it, and [`prefer`](#which-value-wins-prefer) picks the saved value (`backup`, or `older` when the saved value is older) | **restored**: set with the saved value and the configured attributes, replacing the one the browser sent |
| The request carries the cookie otherwise, and the worker may store the SharedID | set again: same value, new `Max-Age` and `Expires`; with `restore`, its value is saved in the keeper |
| The request doesn't carry it, it has `restore`, and the keeper has a value for it | **restored**: set with the saved value and the configured attributes |
| The request doesn't carry it otherwise, or its value is empty | none |
| Any copy of it holds its owner's [opt-out marker](#vendor-opt-out-markers) (`id5id`, `__uid_2`) | none, whatever `prefer` says: neither the marker nor an ID next to it is set again or restored, and with `restore`, its saved value is dropped |
| Its value is quoted (`"…"`), longer than 1024 characters, or has characters a cookie value can't have (spaces, commas, `;`, `\`, non-ASCII) | none: it can't be set again unchanged, so it's left alone (and with `restore`, its saved value is dropped) |
| The worker may not store the SharedID (opt-out, GPC, COPPA, a US Privacy opt-out of sale, consent) | none, and nothing is deleted; the keeper, if the browser has one, is deleted |

The value is copied **byte for byte**. Percent-encoding, base64 padding (`=`), `+` and `/` stay exactly as they are; nothing is decoded or re-encoded. When the `Cookie` header has the same name twice (see below), the first one is used.

The cookie it sets:

```http
Set-Cookie: pbjs-unifiedid=<same value>; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
```

- **`Max-Age`:** `maxAgeDays` × 86400, refreshed on every call.
- **`Domain`:** `.{domain}` from the cookie's `domain` setting, or none with `"domain": "host-only"`. `"domain": "auto"` gives the domain Prebid.js reports on the request (`cookie_domain`, sent with `pixelCookieDomain: true`), checked against the host as [`SID_COOKIE_DOMAIN=auto`](../../../docs/configuration.md#cookie-domain-auto) is, else none (host-only). Without a `domain` setting, `SID_COOKIE_DOMAIN`.
- **`HttpOnly`:** only with `"httpOnly": true`. The default is `false`, because the script that wrote the cookie usually needs to read it.
- **`Path=/`** and **`SameSite=Lax`:** always. Cookies set at another path, or with `SameSite=None` or `Strict`, aren't a good fit for this module.
- **`Secure`:** over https.

A restored cookie gets exactly the same attributes.

## Match the original cookie's attributes

A browser keeps cookies apart by name, **domain** and path. The `Cookie` header only carries names and values, so the worker can't see how a cookie was originally set. If the module sets it with a different domain, the browser ends up with **two** cookies of the same name: the original (still capped at 7 days in Safari) and the reflected one. Both are sent back, and the script that reads the cookie may see either.

So, for each cookie:

- **Domain:**
  - if the original's Domain starts with a dot (`.example.com`), set `"domain": "example.com"`;
  - if it's host-only (`www.example.com`, no dot), set `"domain": "host-only"` (without a `domain`, `SID_COOKIE_DOMAIN` applies);
  - if your scripts write it from several subdomains, pick the domain they use.
- **HttpOnly:** leave it `false` for cookies a script wrote (scripts can't write `HttpOnly` cookies). Set it to `true` only if the script never needs to read the cookie again, which is rare.
- **Path:** the module always sets `Path=/`. A cookie written with another path ends up duplicated, so don't reflect it.

You can check in the browser's developer tools after a `/_sid/sync` or `/_sid/v1` call: there should be one cookie of each name, with the new expiry.

## Walkthrough: make your Prebid.js user IDs sticky

A real site runs more than one user ID from Prebid.js. Besides SharedID, two of the common ones keep their value in a first-party cookie a script writes, which Safari caps at 7 days: Prebid.js's **Unified ID** (`pbjs-unifiedid`, from The Trade Desk) and **LiveIntent**'s (`_lc2_fpi`). This walkthrough ties the two per-cookie sections below into one deployment: the Prebid.js config a publisher really runs, and the single `reflect` config that makes all of their cookies server-set. It's the setup the project's [live demo](https://e2e.sharedid.dev/demo/) runs on every deployment. The two sections that follow it, [Unified ID](#make-prebidjss-unified-id-sticky-and-server-set) and [LiveIntent](#make-liveintents-first-party-id-sticky), are the per-cookie reference; read them for the detail behind each line here.

This assumes SharedID Edge is already deployed on your own domain, answering `/_sid/*` on the site's own IP addresses. If it isn't, deploy it first (see [Pick your platform](../../../README.md#pick-your-platform)); nothing below works until a server-set cookie from `/_sid/*` survives Safari's cap, which is what deploying it gives you.

### 1. The Prebid.js side

Configure the User ID module as you would without SharedID Edge, with all three IDs. Nothing here is special to `reflect`: it reads the same cookies these modules already write.

```js
pbjs.setConfig({
  userSync: {
    auctionDelay: 300,
    userIds: [
      {
        name: 'sharedId',
        params: { pixelUrl: '/_sid/sync', extend: true, pixelConsent: true },
        storage: { type: 'cookie', name: '_pubcid', expires: 365 }
      },
      {
        name: 'unifiedId',
        params: { partner: '<your Trade Desk partner ID>' },
        storage: { type: 'cookie', name: 'pbjs-unifiedid', expires: 30, serverSet: true }
      },
      {
        name: 'liveIntentId',
        params: { publisherId: '<your LiveIntent publisher ID>' },
        storage: { type: 'cookie', name: '_li_pbid', expires: 1 }
      }
    ]
  }
});
```

- **`sharedId`** is the base: `pixelUrl: '/_sid/sync'` with `extend: true` is what makes Prebid.js call the worker on page views, and that one call carries the other cookies and reflects them too. See [Configure Prebid.js](../../../docs/prebid.md) for `pixelConsent`, `pixelCookieDomain` and the cookie-domain rules.
- **`unifiedId`** writes `pbjs-unifiedid` (and its consent hash `pbjs-unifiedid_cst`) from page script. `serverSet: true` (Prebid.js 11.60.0 and later) tells the User ID module that a server renews the cookie, so when it fetches the same ID again it doesn't write `pbjs-unifiedid` from script; it writes only the consent hash (see [How Prebid.js writes it](#how-prebidjs-writes-pbjs-unifiedid)).
- **`liveIntentId`** runs LiveConnect, which writes `_lc2_fpi` from page script on your registrable domain. LiveConnect keeps its own resolved ID in `_li_pbid`; the cookie you reflect is `_lc2_fpi`, not `_li_pbid`.
- **Watch LiveIntent under GDPR.** Where GDPR applies, LiveConnect stores and sends nothing, and the LiveIntent User ID module's callback **never completes**: `pbjs.getUserIdsAsync()` doesn't resolve, and every auction waits its full `auctionDelay` (300 ms above). This is a real gotcha, not a SharedID Edge one — there's nothing for `reflect` to do, since there's no cookie. Load `liveIntentId` only where GDPR doesn't apply (as the demo page does), or keep `auctionDelay` low enough to absorb the wait. See [Make LiveIntent's first-party ID sticky](#make-liveintents-first-party-id-sticky).

### 2. The `reflect` config

List all the ID cookies in one `reflect` block (`SID_MODULE_CONFIG`, in `packages/adapters/cloudflare/wrangler.jsonc` or your platform's environment). This is the configuration the demo ships:

```json
{
  "reflect": {
    "cookies": [
      { "name": "pbjs-unifiedid", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false, "restore": true },
      { "name": "pbjs-unifiedid_cst", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false, "restore": true },
      { "name": "_lc2_fpi", "maxAgeDays": 400, "httpOnly": false, "restore": true, "prefer": "backup" },
      { "name": "_lc2_fpi_meta", "maxAgeDays": 400, "httpOnly": false, "restore": true }
    ]
  }
}
```

As the escaped variable:

```jsonc
"vars": {
  "SID_MODULES": "reflect",
  "SID_MODULE_CONFIG": "{\"reflect\":{\"cookies\":[{\"name\":\"pbjs-unifiedid\",\"maxAgeDays\":365,\"domain\":\"host-only\",\"httpOnly\":false,\"restore\":true},{\"name\":\"pbjs-unifiedid_cst\",\"maxAgeDays\":365,\"domain\":\"host-only\",\"httpOnly\":false,\"restore\":true},{\"name\":\"_lc2_fpi\",\"maxAgeDays\":400,\"httpOnly\":false,\"restore\":true,\"prefer\":\"backup\"},{\"name\":\"_lc2_fpi_meta\",\"maxAgeDays\":400,\"httpOnly\":false,\"restore\":true}]}}"
}
```

Line by line:

- **`pbjs-unifiedid` and `pbjs-unifiedid_cst`:** both, host-only, `restore`. The consent hash matters — if Safari drops it, Prebid.js treats consent as changed and rewrites the ID from script, undoing the fix. One year (`maxAgeDays: 365`). See [Unified ID](#make-prebidjss-unified-id-sticky-and-server-set).
- **`_lc2_fpi`:** no `domain`, so it gets `SID_COOKIE_DOMAIN`'s domain — your registrable domain, which is where LiveConnect writes it (and what SharedID needs anyway). `prefer: "backup"` keeps the saved ID over a new one LiveConnect mints after a deletion. 400 days (`maxAgeDays: 400`, the browser cap). See [LiveIntent](#make-liveintents-first-party-id-sticky).
- **`_lc2_fpi_meta`:** LiveConnect's companion record for `_lc2_fpi`; keep it alongside so the two stay together.

**Sync caching.** With the default `SID_SYNC_CACHE_SECONDS` (a day), the browser caches each `/_sid/sync` response, so Prebid.js's pixel runs the worker — and re-sets these cookies server-set — about once a day per browser, not on every page view. LiveConnect rewrites `_lc2_fpi` from script on the page views in between (and the User ID module rewrites `pbjs-unifiedid_cst` when consent changes), which flips them back to script-set until the next worker call. That's still enough to beat Safari's 7-day cap, since the worker re-sets them well inside a week and the `HttpOnly` [keeper](#the-keeper-cookie) restores any it does drop (see [When it runs](#when-it-runs-_sidsync-and-_sidv1)). To re-set them server-set on **every** page view instead — which is what the [live demo](https://e2e.sharedid.dev/demo/) does, and what makes the two-page check below show a fresh `Set-Cookie` without disabling the cache — add `SID_SYNC_CACHE_SECONDS: "0"`, at the cost of one worker request per page view.

**The domain rule.** A cookie is set with the same `Domain` the script that wrote it used, or the browser keeps two copies and your scripts may read the wrong one (see [Match the original cookie's attributes](#match-the-original-cookies-attributes) and [Duplicates](#duplicates)). To find each one: load a page with the config above, open developer tools (Chrome or Edge: Application, Cookies, your site; Safari: Develop, Show Web Inspector, Storage, Cookies) and read the **Domain** column. The User ID module writes `pbjs-unifiedid` **host-only** (`www.example.com`, no leading dot) — `"domain": "host-only"`. LiveConnect writes `_lc2_fpi` on the **registrable domain** (`.example.com`, with a dot; it notes which in the session cookie `_li_dcdm_c`) — matched here by leaving `domain` out so it takes `SID_COOKIE_DOMAIN`. On a host under a public suffix (`*.cloudfront.net`, `*.vercel.app`), both are the host itself.

### 3. Verify it worked

Load two pages (the first visit stores the IDs; the second page view's pixel call is the first to carry them), then, in developer tools:

- **Network:** select the second `/_sid/sync` request (if it says "(disk cache)", tick Disable cache and reload). Its response headers have a `Set-Cookie` for each cookie, with the value the request's `Cookie` header carried and a long `Max-Age` — `31536000` (a year) for `pbjs-unifiedid`, `34560000` (400 days) for `_lc2_fpi` — plus one `Set-Cookie: _sid_keep=…; …; HttpOnly` for the keeper. A server-set cookie is one that arrives in a response header like this, not from `document.cookie`.
- **Application (Storage in Safari), Cookies:** exactly one cookie of each name (two means the `domain` doesn't match — see [Duplicates](#duplicates)), each **Expires** a year or 400 days out rather than 7 or 30 days, and the value unchanged. `_sid_keep` is there with **HttpOnly** ticked. In code, `cookieStore.get('pbjs-unifiedid')` reports the same far-off `expires`.
- **The demo panel:** on [e2e.sharedid.dev/demo](https://e2e.sharedid.dev/demo/), open a deployment and the panel shows, with green checks, the cookie the server set, how long your browser will keep it, and the ID Prebid.js puts into bid requests. Its LiveIntent row has a "delete and reload" that proves the saved value comes back.
- **Real Safari, the point of all this:** come back after more than 7 days. The same `pbjs-unifiedid` and `_lc2_fpi` are still there, their expiry still far off. A script-set cookie would have been capped at 7 days and gone; a server-set one from your own domain isn't, which is what you've just confirmed.

### 4. Known caveats

Two things don't fully resolve here, both documented in the per-cookie sections — cross-linked, not repeated:

- **Unified ID needs Prebid.js 11.60.0 or later for `serverSet`.** Earlier releases ignore the flag and rewrite `pbjs-unifiedid` from script whenever they fetch it again (a consent change, a missing `_cst`/`_last`, `refreshInSeconds`), even with an unchanged ID, so between those events the cookie is script-set until the next page view's pixel call. With the flag, only a **different** ID is written from script; The Trade Desk may return one when it's fetched again without its third-party cookie. See [How Prebid.js writes `pbjs-unifiedid`](#how-prebidjs-writes-pbjs-unifiedid).
- **LiveIntent does nothing under GDPR** (step 1): no `_lc2_fpi` to reflect, and the User ID callback never resolves. See [Make LiveIntent's first-party ID sticky](#make-liveintents-first-party-id-sticky).

## Make Prebid.js's Unified ID sticky and server-set

**The problem.** Prebid.js's [Unified ID module](https://docs.prebid.org/dev-docs/modules/userid-submodules/unified.html) (`unifiedIdSystem`) fetches The Trade Desk's ID and the User ID module stores it with `document.cookie`, in the cookie `storage.name` names (`pbjs-unifiedid` below), with its consent hash in `pbjs-unifiedid_cst`. In Safari, a cookie written by script lasts at most 7 days, however long `storage.expires` asks for. A visitor who comes back after 8 days has no stored ID, so Prebid.js fetches one again, and without The Trade Desk's third-party cookie (which Safari blocks) that's usually a new one: they look like a new user to the bidders that use it.

> **Needs Prebid.js 11.60.0 or later,** for the User ID module's `storage.serverSet` flag. With it, when the User ID module fetches the Unified ID again and gets the ID the cookie already holds, it writes only the bookkeeping (`pbjs-unifiedid_cst`, `pbjs-unifiedid_last`), not `pbjs-unifiedid`, so the server's expiry stands. Earlier releases rewrite `pbjs-unifiedid` from page script on every fetch, even with an unchanged ID (see [How Prebid.js writes it](#how-prebidjs-writes-pbjs-unifiedid)).

**The fix.** Have the worker set both cookies again from your own domain. A cookie set in an HTTP response (a server-set cookie) isn't held to the 7-day cap, provided the worker answers on your site's own IP addresses (see [Troubleshooting](#troubleshooting)). Prebid.js's own pixel call carries them on every page view, so no page code is needed.

1. **Look at the original cookies.** With the Prebid.js configuration below, load a page, then in Chrome or Edge: developer tools, Application, Cookies, your site. In Safari: Develop, Show Web Inspector, Storage, Cookies. Find `pbjs-unifiedid` and note:
   - **Domain:** the User ID module writes Unified ID's cookies **host-only** (the host name, `www.example.com`, without a leading dot; unlike SharedID, the module has no domain setting). Use `"domain": "host-only"`, so the browser keeps one copy of each, not two (see [Duplicates](#duplicates)). In general, `.example.com` (with the dot) means `"domain": "example.com"`; leaving `domain` out gives the cookie `SID_COOKIE_DOMAIN`'s domain.
   - **HttpOnly:** it won't be ticked, since a script wrote it. Keep `"httpOnly": false`, or Prebid.js can no longer read it.
   - **Expires:** in Safari, at most 7 days away. That's what you're fixing.

   The Prebid.js side, as the [browser tests](../../../e2e/AGENTS.md) run it (with a publisher's own `partner` in place of `url`, which there points at a test stand-in on the same site), with `serverSet: true` on Unified ID's storage:

   ```js
   pbjs.setConfig({
     userSync: {
       userIds: [
         { name: 'sharedId', params: { pixelUrl: '/_sid/sync', extend: true }, storage: { type: 'cookie', name: '_pubcid', expires: 365 } },
         { name: 'unifiedId', params: { partner: '<your TTD partner ID>' }, storage: { type: 'cookie', name: 'pbjs-unifiedid', expires: 30, serverSet: true } }
       ]
     }
   });
   ```

2. **Configure the module** (`wrangler.jsonc`, or the Node.js server's environment), with **both** cookies:

   ```jsonc
   "vars": {
     "SID_MODULES": "reflect",
     "SID_MODULE_CONFIG": "{\"reflect\":{\"cookies\":[{\"name\":\"pbjs-unifiedid\",\"maxAgeDays\":365,\"domain\":\"host-only\",\"httpOnly\":false,\"restore\":true},{\"name\":\"pbjs-unifiedid_cst\",\"maxAgeDays\":365,\"domain\":\"host-only\",\"httpOnly\":false,\"restore\":true}]}}"
   }
   ```

   Readable:

   ```json
   {
     "reflect": {
       "cookies": [
         { "name": "pbjs-unifiedid", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false, "restore": true },
         { "name": "pbjs-unifiedid_cst", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false, "restore": true }
       ]
     }
   }
   ```

   - `maxAgeDays: 365` gives a one-year expiry, refreshed on every call.
   - `domain` and `httpOnly` match the originals, so the browser keeps one of each, not two.
   - **Keep `pbjs-unifiedid_cst` too.** The User ID module reads it on every page view, and when it's missing it treats consent as changed and fetches the ID again (see [How Prebid.js writes it](#how-prebidjs-writes-pbjs-unifiedid)). Left to Safari's 7-day cap, that's a fetch a week, and each one is a chance of a new ID.
   - `restore: true` is optional. It saves both in the [keeper](#the-keeper-cookie), so if they're deleted, Prebid.js's pixel call sets the old values again. Leave it out if a deletion means something (for example, an opt-out).
   - With `refreshInSeconds` on `unifiedId`, add `pbjs-unifiedid_last` to the list too: the User ID module fetches the ID again when it's missing. With `serverSet`, a refresh that returns the same ID writes only `_cst` and `_last` from script.

3. **Let Prebid.js's pixel call carry them.** With `pixelUrl: '/_sid/sync'` and `extend: true` (see [Configure Prebid.js](../../../docs/prebid.md)), Prebid.js calls the worker on page views, and that call reflects both cookies when the browser has them. On a first visit the User ID module stores the Unified ID once its fetch has answered, usually after the pixel call, so the next page view's call is the first to carry it.

4. **Verify.** Load two pages, then in the developer tools:
   - **Network:** select the second page view's `/_sid/sync` request; if it says "(disk cache)", disable the cache and reload. Its response headers include `Set-Cookie: pbjs-unifiedid=…; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure` and the same for `pbjs-unifiedid_cst`, with the values the request's `Cookie` header carried. With `restore`, there's also `Set-Cookie: _sid_keep=…; …; HttpOnly`.
   - **Application (Storage in Safari), Cookies:** there's exactly one `pbjs-unifiedid` (two mean `domain` doesn't match; see [Duplicates](#duplicates)), its **Expires** is a year from now (not 7 or 30 days), and its value hasn't changed. The same for `pbjs-unifiedid_cst`. `_sid_keep` is there too, with **HttpOnly** ticked.
   - In Safari, check again after more than 7 days: the same `pbjs-unifiedid`, still a year away.

### How Prebid.js writes `pbjs-unifiedid`

What the [browser tests](../../../e2e/AGENTS.md) record (Prebid.js 11.60.0, with `storage.serverSet: true`), with a wrapper around `document.cookie` that logs every write page script makes:

- **First visit:** the User ID module writes `pbjs-unifiedid` and `pbjs-unifiedid_cst` from page script (`modules/userId/storage.ts`, `setValueInCookie`), after the Unified ID fetch answers.
- **Later page views:** it reads the stored ID and, with the same consent, writes nothing: the server-set cookies keep their year. The Unified ID module has no `extendId`, so nothing else runs.
- **It fetches the ID again** whenever it calls the module's `getId` again (`modules/userId/index.ts`, `populateSubmoduleId`; `storage.ts`, `needsRefresh`):
  - `pbjs-unifiedid_cst` is missing, or differs from this page view's consent (`consentChanged`): any change to the TC string, GPP, US Privacy or COPPA signal;
  - `refreshInSeconds` is set and has passed, or `pbjs-unifiedid_last` is missing;
  - `pbjs-unifiedid` itself is missing (deleted, or capped by Safari before the worker first saw it).

  When the fetch answers, the User ID module compares the ID with what `pbjs-unifiedid` holds at that moment. **The same ID:** with `serverSet`, it writes only `pbjs-unifiedid_cst` (and `pbjs-unifiedid_last` with `refreshInSeconds`) from page script, and the server-set `pbjs-unifiedid` keeps its year. The browser tests check this for a missing `_cst`, a consent change and `refreshInSeconds`. Those bookkeeping cookies are script-set again until the next page view's pixel call, which is why they're reflected too. **A different ID** (The Trade Desk's real endpoint may return one, without its third-party cookie) is written from page script, replacing the stored one (with the default `prefer`, the browser's value wins), and is script-set until the next page view's pixel call sets it from the server.

  **A deleted `pbjs-unifiedid` with `restore`:** the pixel call sets the saved value again from the keeper. The fetch usually answers after that, so the cookie already holds the same ID and nothing is written from script; in the browser tests (Chromium, Firefox, WebKit) that's what happens every time. If the fetch answers first, the User ID module writes the ID from script, and the next page view's pixel call makes it server-set again.

Without `serverSet`, or before Prebid.js 11.60.0, the User ID module writes `pbjs-unifiedid` from page script, with `storage.expires`, on every one of those fetches, even with an unchanged ID. Its fetch answers after the pixel call, so the cookie is script-set until the next page view's pixel call; if the visitor doesn't come back within Safari's 7 days, it's lost.

Only set `serverSet` when the worker really reflects `pbjs-unifiedid`: with the flag, the User ID module no longer renews the cookie's expiry when it fetches an unchanged ID, and leaves that to the server.

## Make LiveIntent's first-party ID sticky

**The problem.** Prebid.js's [LiveIntent module](https://docs.prebid.org/dev-docs/modules/userid-submodules/liveintent.html) (`liveIntentIdSystem`) runs LiveIntent's LiveConnect, which keeps a first-party ID in the cookie `_lc2_fpi` (`<domain hash>--<ULID>`), written with `document.cookie` on the highest domain it can (the registrable domain, such as `.example.com`; it remembers which in the session cookie `_li_dcdm_c`), with a 730-day expiry. Safari caps it at 7 days. A visitor who comes back after 8 days gets a new `_lc2_fpi`.

**The fix.** Have the worker set `_lc2_fpi` from your own domain on Prebid.js's pixel call, keep a backup of it, and prefer the backup to a new ID:

```json
{
  "reflect": {
    "cookies": [
      { "name": "_lc2_fpi", "maxAgeDays": 400, "httpOnly": false, "restore": true, "prefer": "backup" },
      { "name": "_lc2_fpi_meta", "maxAgeDays": 400, "httpOnly": false, "restore": true }
    ]
  }
}
```

- **No `domain`:** the cookie then gets `SID_COOKIE_DOMAIN`'s domain, which is where LiveConnect writes it when `SID_COOKIE_DOMAIN` is your registrable domain (as Prebid.js needs for SharedID). On a host under a public suffix (`*.cloudfront.net`, `*.vercel.app`), both are the host itself. Check one `_lc2_fpi` in the developer tools, with the Domain `_li_dcdm_c` holds.
- **`maxAgeDays: 400`:** the most this module sets, since browsers cap a cookie's lifetime at 400 days (Chrome and Firefox also cap LiveConnect's own 730).
- **`prefer: "backup"`:** when `_lc2_fpi` is gone (Safari's cap, or a cleaner that leaves the `HttpOnly` [keeper](#the-keeper-cookie)), LiveConnect mints a new ID before Prebid.js's pixel call, so the call carries the new one. With `"backup"`, the worker sets the saved ID over it, and from the next page view LiveConnect reads the old ID again. LiveConnect never changes `_lc2_fpi` on purpose.
- **`_lc2_fpi_meta`:** LiveConnect 7.2 records when it wrote `_lc2_fpi` in `_lc2_fpi_meta` (`{"w":<time>}`) and rewrites both from page script when that record is missing or older than the one in local storage. Keep it in the list, so where it's written it's kept with the ID. In the [browser tests](../../../e2e/AGENTS.md), with Prebid.js 11.53.0's bundle, LiveConnect never wrote it.
- **Where GDPR applies, LiveConnect stores nothing** (its privacy mode: no `_lc2_fpi`, and no requests), so there's nothing to reflect. Its ID request isn't made either, so the User ID module's callback for it never completes: `pbjs.getUserIdsAsync()` doesn't resolve, and an auction waits its full `auctionDelay`. The [browser tests](../../../e2e/AGENTS.md) record it.
- The module's `liCollectConfig.fpiExpirationDays` setting doesn't change the cookie's lifetime with LiveConnect 7.2.

**How LiveConnect writes it.** In the browser tests (Prebid.js 11.60.0, Chromium, Firefox and WebKit), LiveConnect writes `_lc2_fpi` from page script on **every** page view, with the same value, while Prebid.js's User ID module starts, so before the pixel call: the call carries it, and the worker's `Set-Cookie` lands last. Every page view ends with the cookie server-set, for 400 days, which is what Safari keeps. No change to Prebid.js or LiveConnect is needed for this.

## Make Lotame's Panorama ID sticky

**The problem.** Prebid.js's [Lotame Panorama ID module](https://docs.prebid.org/dev-docs/modules/userid-submodules/lotame.html) (`lotamePanoramaIdSystem`) keeps Lotame's 9-month profile ID in the first-party cookie `_cc_id`, written with `document.cookie` on your root domain (`.example.com`). That cookie is what keeps the Panorama ID stable: when the Panorama ID expires, the module asks Lotame again and sends `_cc_id` as `fp`, and Lotame answers with the same Panorama ID. In Safari the module asks Lotame's cookieless host (`c.ltmsphrcl.net`), so `_cc_id` is all there is to go on. Safari caps it at 7 days, along with the copy the module keeps in local storage. A visitor who comes back after 8 days has no `_cc_id`, and gets a new Panorama ID.

**The fix.** Have the worker set `_cc_id` from your own domain on Prebid.js's pixel call, and tell the module a server keeps it:

```json
{
  "reflect": {
    "cookies": [
      { "name": "_cc_id", "maxAgeDays": 270, "httpOnly": false, "restore": true }
    ]
  }
}
```

```js
{
  name: 'lotamePanoramaId',
  storage: { type: 'cookie&html5', name: 'panoramaId', serverSet: true }
}
```

- **No `domain`:** the cookie gets `SID_COOKIE_DOMAIN`'s domain. That's where the module writes `_cc_id` when `SID_COOKIE_DOMAIN` is your registrable domain (as Prebid.js needs for SharedID). Check that there's one `_cc_id` in the developer tools, with a Domain of `.example.com`.
- **`maxAgeDays: 270`:** the module's own 9 months.
- **`httpOnly: false`:** the module reads `_cc_id` from script.
- **`restore: true`:** if `_cc_id` is deleted, the next pixel call sets the saved value again from the [keeper](#the-keeper-cookie). The module doesn't notice a missing `_cc_id` until its Panorama ID expires, so the restore usually lands first. If the local storage the module keeps is gone too (as Safari's cap leaves it), the module asks Lotame straight away, without `fp`. Lotame may then return a new profile ID, which the module writes from script and which wins (the default `prefer`).
- **`serverSet: true`** (Prebid.js 11.56.0 and later): when Lotame returns the profile ID `_cc_id` already holds, the module doesn't write it from script again, so the server's expiry stands. The same goes for the `panoramaId` cookie. A different value is still written. `panoramaId_expiry` changes on every refresh, so it's always written. Without the flag, every refresh rewrites `_cc_id` from script, which makes it script-set (capped at 7 days in Safari) until the next pixel call sets it from the server again. **Set it only with `reflect` on `_cc_id`:** with the flag on, script no longer renews an unchanged `_cc_id`, so its lifetime depends on the server. With debug logging on, the module notes once per page that `serverSet` is on.
- **`storage` is needed for `serverSet`.** With `storage` configured, the module manages `panoramaId` itself, and the User ID module keeps no copy of its own. The module's `storage.name` must be `panoramaId`.
- **`panoramaId` and `panoramaId_expiry` don't need reflecting.** As long as `_cc_id` survives, an expired or missing Panorama ID is fetched again with `fp` and comes back the same. With Prebid.js's `storageControl` module, they aren't cookies at all: Lotame discloses them as local storage only, so `storageControl` blocks the module's cookie writes for them, and they're kept in local storage.

**Verify.** Load two pages, then in the developer tools:

- **Network:** the second page view's `/_sid/sync` response has `Set-Cookie: _cc_id=…; Max-Age=23328000; Expires=…; Path=/; Domain=example.com; SameSite=Lax; Secure`, with the value the request's `Cookie` header carried.
- **Application (Storage in Safari), Cookies:** one `_cc_id`, its **Expires** 270 days out.
- **After the Panorama ID expires** (`panoramaId_expiry` in local storage, a Unix time in milliseconds): the module's request to Lotame carries `fp=` with your `_cc_id`, and `_cc_id` keeps its 270-day expiry. A page-script write would reset it to the module's own 9 months, and to 7 days in Safari.

The [browser tests](../../../e2e/AGENTS.md) check this with Prebid.js 11.60.0 and Lotame's hosts answered by a stub, in Chromium, Firefox and WebKit. They check that the unchanged `_cc_id` isn't written from page script when the module asks again (and is, without `serverSet`), and that a deleted `_cc_id` comes back from the keeper. On the live test deployments, which reflect `_cc_id` as above, they check against Lotame's real ID hosts that the profile ID Lotame gives is set from the server for 270 days, and that a deleted `_cc_id` comes back with it. The test page loads the module only with `?lotame=on`.

## Make Criteo's ID sticky

**The problem.** Prebid.js's [Criteo ID module](https://docs.prebid.org/dev-docs/modules/userid-submodules/criteo.html) (`criteoIdSystem`) keeps two first-party cookies, written with `document.cookie` on your root domain (`.example.com`) for 390 days: `cto_bidid`, the Criteo ID bidders receive, and `cto_bundle`, which the module sends back to Criteo on every page view so Criteo can recognise the browser. In Safari, without Criteo's third-party cookie, `cto_bundle` is all there is to go on. Safari caps both at 7 days, along with the copies the module keeps in local storage. A visitor who comes back after 8 days has neither, and gets a new Criteo ID.

**The fix.** Have the worker set both cookies from your own domain on Prebid.js's pixel call:

```json
{
  "reflect": {
    "cookies": [
      { "name": "cto_bidid", "maxAgeDays": 390, "httpOnly": false, "restore": true },
      { "name": "cto_bundle", "maxAgeDays": 390, "httpOnly": false, "restore": true }
    ]
  }
}
```

And, once your Prebid.js has it, tell the module a server keeps them:

```js
{
  name: 'criteo',
  storage: { type: 'cookie&html5', name: 'criteoId', serverSet: true }
}
```

- **No `domain`:** the cookies get `SID_COOKIE_DOMAIN`'s domain, which is where the module writes them (the registrable domain) when `SID_COOKIE_DOMAIN` is your registrable domain, as Prebid.js needs for SharedID. Check that there's one `cto_bidid` and one `cto_bundle` in the developer tools, each with a Domain of `.example.com`.
- **`maxAgeDays: 390`:** the module's own lifetime.
- **`httpOnly: false`:** the module reads both from script.
- **`restore: true`:** if they're deleted, the next pixel call sets the saved values again from the [keeper](#the-keeper-cookie). The module reads `cto_bundle` when the page loads, before the pixel call, so on that page view it falls back to its local storage copy, or asks Criteo without one; what Criteo answers is written from script and wins (the default `prefer`).
- **`serverSet: true`** (the Prebid.js release that includes prebid/Prebid.js#16605; pending): when Criteo returns the `cto_bidid` and `cto_bundle` the cookies already hold, the module doesn't write them from script again, so the server's expiry stands. A different value is still written, and a missing ID still deletes `cto_bidid`. Without the flag (and in Prebid.js releases without it), the module rewrites both from script on every page view, which makes them script-set (capped at 7 days in Safari) until the next pixel call sets them from the server again. **Set it only with `reflect` on both cookies:** with the flag on, script no longer renews an unchanged cookie, so its lifetime depends on the server.
- **`storage` is needed for `serverSet`, and the module then manages it.** Criteo asks publishers not to configure `storage` for this module, since the User ID module would cache the ID and skip Criteo's call on later page views. With `serverSet`, the User ID module keeps no copy and the module still calls Criteo on every page view. `storage.name` must be a name the module doesn't use itself (`criteoId`, not `cto_bidid`).
- **It helps only while Criteo answers with the same values.** The module writes whatever Criteo returns; if Criteo returns a new `cto_bundle` on each call, it's written from script on every page view, with or without the flag, and only the next pixel call makes it server-set again. Check this on your own site: the **Verify** steps below show it.
- **Prebid.js's `storageControl` module blocks `cto_bidid`.** Criteo discloses `cto_bundle` (as a cookie and in local storage) but not `cto_bidid`, so with `storageControl` at its default (`strict`) enforcement the module can't store `cto_bidid` at all, and only `cto_bundle` is kept. That doesn't stop `reflect` from keeping `cto_bundle`.

**Verify.** Load three pages, then in the developer tools:

- **Network:** from the second page view on, each `/_sid/sync` response has `Set-Cookie: cto_bidid=…` and `Set-Cookie: cto_bundle=…`, each `; Max-Age=33696000; Expires=…; Path=/; Domain=example.com; SameSite=Lax; Secure`, with the values the request's `Cookie` header carried. The module's request to `gum.criteo.com` carries `bundle=` with your `cto_bundle`; compare the `bundle` in Criteo's answer with it.
- **Application (Storage in Safari), Cookies:** one `cto_bidid` and one `cto_bundle`, their **Expires** 390 days out. With `serverSet`, that stays so after Criteo's answer on the third page view; a page-script write would show the expiry counted from that write, and in Safari 7 days.

The [browser tests](../../../e2e/AGENTS.md) check this with Criteo's host answered by a stub, in Chromium, Firefox and WebKit: both cookies are set from the server for 390 days on the cookie domain, deleted ones come back from the keeper, and without `serverSet` the module writes them from page script on every page view. The test that `serverSet` stops those writes waits for a Prebid.js release with the flag. The test page loads the module only with `?criteo=on` (or `?criteo=serverSet`).

## Make Teads' ID sticky

**The problem.** Prebid.js's [Teads ID module](https://docs.prebid.org/dev-docs/modules/userid-submodules/teads.html) (`teadsIdSystem`) keeps its ID in the first-party cookie `_tfpvi`, written with `document.cookie`, **host-only** (`www.example.com`, no `Domain`), for 365 days. On every page view it sends `_tfpvi` to Teads (`at.teads.tv`) and writes back the ID Teads returns. Safari caps it at 7 days; a visitor who comes back after 8 days has no `_tfpvi`, and gets a new Teads ID.

**The fix.** Have the worker set `_tfpvi` from your own host on Prebid.js's pixel call:

```json
{
  "reflect": {
    "cookies": [
      { "name": "_tfpvi", "maxAgeDays": 365, "domain": "host-only", "httpOnly": false, "restore": true }
    ]
  }
}
```

And, once your Prebid.js has it, tell the module a server keeps it:

```js
{
  name: 'teadsId',
  params: { pubId: 1234 },
  storage: { type: 'cookie', name: 'teadsId', serverSet: true }
}
```

- **`domain: "host-only"`:** the module writes `_tfpvi` without a `Domain`, so the worker must too, or the browser keeps two copies (see [Duplicates](#duplicates)). This also means the worker must answer on the same host as the page.
- **`maxAgeDays: 365`:** the module's own year.
- **`httpOnly: false`:** the module reads `_tfpvi` from script.
- **`restore: true`:** if `_tfpvi` is deleted, the next pixel call sets the saved value again from the [keeper](#the-keeper-cookie). The module reads `_tfpvi` when the page loads, before the pixel call, so on that page view it asks Teads without one; what Teads answers is written from script and wins (the default `prefer`).
- **`serverSet: true`** (the Prebid.js release that includes prebid/Prebid.js#16606; pending): when Teads returns the ID `_tfpvi` already holds, the module doesn't write it from script again, so the server's expiry stands. A different ID is still written, and an empty answer still deletes the cookie. Without the flag (and in Prebid.js releases without it), every page view rewrites `_tfpvi` from script, which makes it script-set (capped at 7 days in Safari) until the next pixel call sets it from the server again. **Set it only with `reflect` on `_tfpvi`:** with the flag on, script no longer renews an unchanged `_tfpvi`, so its lifetime depends on the server.
- **`storage` is needed for `serverSet`, and the module then manages it:** the User ID module keeps no copy, and the module still asks Teads on every page view. `storage.name` must be a name the module doesn't use itself (`teadsId`, not `_tfpvi`).
- **Prebid.js's `storageControl` module blocks `_tfpvi`.** Teads' device storage disclosure lists nothing, so with `storageControl` at its default (`strict`) enforcement the module can't store `_tfpvi` at all, and there's nothing to reflect.

**Verify.** Load three pages, then in the developer tools:

- **Network:** from the second page view on, each `/_sid/sync` response has `Set-Cookie: _tfpvi=…; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure`, with no `Domain`, and the value the request's `Cookie` header carried. The module's request to `at.teads.tv` carries `tfpvi=` with your `_tfpvi`.
- **Application (Storage in Safari), Cookies:** one `_tfpvi`, on your page's host, its **Expires** 365 days out. With `serverSet`, that stays so after Teads' answer on the third page view.

The [browser tests](../../../e2e/AGENTS.md) check this with Teads' host answered by a stub, in Chromium, Firefox and WebKit: `_tfpvi` is set from the server for 365 days, host-only, a deleted one comes back from the keeper, and without `serverSet` the module writes it from page script on every page view. The test that `serverSet` stops those writes waits for a Prebid.js release with the flag. The test page loads the module only with `?teads=on` (or `?teads=serverSet`).

## Duplicates

A browser can hold two cookies with the same name, set with different `Domain`s: a host-only `pbjs-unifiedid` from Prebid.js next to a `Domain=.example.com` copy this module sets when `domain` isn't `host-only`, say. It sends both, and the `Cookie` header doesn't say which is which. The module reflects the **first** (browsers list the older copy first). Then:

- **Same value in every copy:** it also deletes the host-only copy (an empty value, `Max-Age=0`, no `Domain`), which leaves the domain copy alone, so the browser keeps one. This needs the copy it sets to have a domain (the cookie's `domain`, else `SID_COOKIE_DOMAIN`).
- **Different values:** it deletes neither. The other copy may be the vendor's newer write, such as a rotated ID or its opt-out, and the module never overrides that. Set `domain` to match where the vendor writes the cookie, and the copies stop diverging.
- **The keeper** (`_sid_keep`) is this worker's own, so a host-only duplicate of it is always deleted.

## Restore Google Analytics and Ads cookies after Safari deletes them (`_ga`, `_gcl_aw`, `_gcl_au`)

Google's tag (gtag.js, or Google Tag Manager) writes its cookies with `document.cookie`:
- `_ga`: the Google Analytics client ID;
- `_gcl_aw`: the Google Ads click ID (`gclid`) from an ad click;
- `_gcl_au`: the conversion linker's own ID.

Safari caps them at 7 days. A visitor who returns after that is counted as a new user, and a conversion can no longer be tied to the ad click. Reflecting the cookies keeps them alive while the visitor keeps coming back; the keeper brings them back when Safari has deleted them anyway.

**If you run server-side Google Tag Manager** on your own hostname, its GA4 client (server managed, the `FPID` cookie) and Conversion Linker (`FPGCLAW` and others) already keep Google's identifiers in server-set cookies. Use those for Google's cookies and leave them out of this module, so two servers don't restore different values: see [Google's cookies: the keeper or sGTM, not both](../../../docs/sgtm.md#googles-cookies-the-keeper-or-sgtm-not-both).

### Configuration

gtag usually sets these cookies on your registrable domain (Domain `.example.com`); check yours in the developer tools as in [step 1 above](#make-prebidjss-unified-id-sticky-and-server-set).

```json
{
  "reflect": {
    "cookies": [
      { "name": "_ga", "maxAgeDays": 400, "domain": "example.com", "restore": true, "prefer": "older" },
      { "name": "_gcl_aw", "maxAgeDays": 90, "domain": "example.com", "restore": true },
      { "name": "_gcl_au", "maxAgeDays": 90, "domain": "example.com", "restore": true, "prefer": "older" }
    ],
    "keeper": { "cookie": "_sid_keep", "maxAgeDays": 400 }
  }
}
```

As a variable:

```jsonc
"vars": {
  "SID_MODULES": "reflect",
  "SID_MODULE_CONFIG": "{\"reflect\":{\"cookies\":[{\"name\":\"_ga\",\"maxAgeDays\":400,\"domain\":\"example.com\",\"restore\":true,\"prefer\":\"older\"},{\"name\":\"_gcl_aw\",\"maxAgeDays\":90,\"domain\":\"example.com\",\"restore\":true},{\"name\":\"_gcl_au\",\"maxAgeDays\":90,\"domain\":\"example.com\",\"restore\":true,\"prefer\":\"older\"}],\"keeper\":{\"cookie\":\"_sid_keep\",\"maxAgeDays\":400}}}"
}
```

- **`prefer: "older"`** on `_ga` and `_gcl_au` (recommended): if gtag.js loaded before the worker was called and minted a new `_ga` or `_gcl_au` because Safari had deleted the old one, the worker sees that the new value was created after the saved one and puts the saved one back. See [Which value wins](#which-value-wins-prefer). It only replaces a value with an older one, so a visitor's established client ID is kept, and the cookie is fixed from the **next** page view (the current page's hits were already sent with the new ID).
- **`_gcl_aw` keeps the default, `prefer: "browser"`.** gtag writes `_gcl_aw` only when the visitor lands from an ad click, and its time is that click's. A newer `_gcl_aw` means a newer click, which should replace the old one, so `older` would undo it.

- **`maxAgeDays`:** Google gives `_ga` about 2 years, but browsers cap cookies at 400 days, so 400 is the most you can set. Google gives `_gcl_aw` and `_gcl_au` 90 days by default; keep your tag's setting. The expiry is refreshed on every call, so it counts from the visitor's latest visit, not from when Google first set the cookie.
- **`httpOnly`:** left out (`false`). gtag has to read these cookies.
- **`keeper`:** these are the defaults, so you can leave it out. Its domain defaults to the first `restore` cookie's, `example.com` here.

### Timing: gtag.js reads `_ga` when it loads

The worker only answers `/_sid/*`; it doesn't run before your page's scripts. gtag.js reads `_ga` when it loads. If Safari deleted `_ga` and gtag loads first, it mints a new client ID and writes it: by the time the worker is called, the request carries the new `_ga`, which is present, so it wins and replaces the saved one.

Prebid.js's pixel call (`/_sid/sync`) usually comes after gtag.js has loaded, so on its own it restores `_ga` too late. It still keeps the cookies refreshed on every visit, and restores `_gcl_aw` (see below). To keep the `_ga` client ID through a deletion, call `/_sid/v1` **before gtag.js loads**, and load gtag when the call is done (or after a short timeout, so a slow call never holds analytics back):

```html
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag() { dataLayer.push(arguments); }
  gtag('js', new Date());
  gtag('config', 'G-XXXXXXXXXX');

  // Restore _ga, _gcl_aw and _gcl_au first, then load gtag.js.
  Promise.race([
    fetch('/_sid/v1', { credentials: 'include' }).catch(() => {}),
    new Promise(resolve => setTimeout(resolve, 500))
  ]).then(() => {
    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=G-XXXXXXXXXX';
    document.head.appendChild(script);
  });
</script>
```

The restored cookies are set by the `/_sid/v1` response, so gtag.js finds them when it loads. With Google Tag Manager, load the container the same way.

If you'd rather not change how gtag loads, rely on Prebid.js's pixel call, or call `/_sid/v1` anywhere on the page. Cookies the browser still has are refreshed as usual. Cookies Safari deleted are restored on that call, but that page view has already run without them: **the restore takes effect from the next page view**. gtag writes a new `_ga` on load when it finds none (and the conversion linker does the same for `_gcl_au`). With `"prefer": "older"`, as in the configuration above, the worker replaces those new values with the older saved ones, so the visitor keeps their client ID from the next page view on; with the default, `"prefer": "browser"`, the new value wins and replaces the saved one. `_gcl_aw`, which is written only when the visitor lands from an ad click, is restored either way. Calling `/_sid/v1` before gtag.js is still the only option that keeps the client ID on the current page view too.

A visitor whose cookies Safari deleted hasn't been back for 7 days, so the browser's cached `/_sid/sync` response (one day by default) has expired by then, and the first pixel call on their return reaches the worker.

If you pass consent to the worker (`gdpr`, `gdpr_consent`), add the same query parameters to that early call.

### Consent and opt-out

- The keeper reflects and restores only when the worker would store the SharedID: not on opt-out, Global Privacy Control, `coppa=1`, a `us_privacy` opt-out of sale, a TC string that doesn't give the SharedID's consent, or GDPR without a TC string. See [Consent and opt-out](#consent-and-opt-out).
- When storage isn't allowed, the worker **deletes the keeper** (it's the worker's own store of these values) but leaves `_ga`, `_gcl_aw` and `_gcl_au` alone: they're Google's tag's cookies, and they expire on their own schedule.
- **`/_sid/optout`** always deletes the keeper. It deletes the Google cookies only if you set `"deleteOnOptOut": true` on them.
- The keeper follows the worker's storage decision, not your CMP's analytics and advertising choices. That decision includes Google Consent Mode's `ad_storage` only with the opt-in [`gcm`](../gcm/README.md) module, when the request carries `gcm_ad_storage=denied` (Prebid.js's pixel call does with `pixelConsent: true` and `consentManagementGcm`), and never `analytics_storage`. If your consent setup can refuse analytics or ads storage while allowing the SharedID, either leave `restore` off, or keep `reflect` off `/_sid/sync` (set `SID_SYNC_MODULES` without it, or to `none`) and call `/_sid/v1` only when those are allowed too.
- If a script deletes one of these cookies on purpose, the keeper restores it on the next call while storage is allowed. Use `restore` only for cookies whose owner doesn't delete them as a signal. Likewise, with `prefer: "older"` a deliberately reset `_ga` (one written with a new client ID) is replaced by the saved one; with `prefer: "backup"`, any new value is.

### Compared with Stape's Cookie Keeper and Cookie Extender

This is similar to Stape's Cookie Keeper power-up, which stores a first-party master cookie through HTTP headers and restores those cookies when Safari deletes them. The two aren't the same product, and this module doesn't aim for exact parity. Here:
- it runs on your own edge worker (or Node.js server), on your domain;
- it runs when Prebid.js calls `/_sid/sync` (at most once per `SID_SYNC_CACHE_SECONDS` in each browser, a day by default) or the page calls `/_sid/v1`, not on every request to your site;
- it follows the worker's consent rules, and opting out deletes the keeper;
- you choose the cookies, their lifetimes and domains, up to 10 per worker.

With [`keeper.mode: "per-cookie"`](#one-keeper-or-a-backup-per-cookie-keepermode), the backups work like Stape's open-source [Cookie Extender](https://github.com/stape-io/cookie-extender-tag) tag instead, a backup cookie per cookie, except that these backups are `HttpOnly`.

## The keeper cookie

- **Name:** `_sid_keep`, or `keeper.cookie`. It can't be one of the configured cookies, a [reserved name](#settings), or one of the worker's configured cookie names.
- **What it holds:** the last known value of every `restore` cookie: the value the browser sent, unless [`prefer`](#which-value-wins-prefer) picked the saved one. Values for cookies the browser no longer has are kept, so they can be restored again later.
- **Format:** base64url (no padding) of a JSON object, `{"_ga":"GA1.1.1234567890.1700000000","_gcl_au":"1.1.987654321.1700000000"}` becomes `eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAiLCJfZ2NsX2F1IjoiMS4xLjk4NzY1NDMyMS4xNzAwMDAwMDAwIn0`. That keeps it a valid cookie value whatever characters the saved values use. It's not encrypted: anyone with the browser's cookies can read it, as they can read the cookies themselves. It's `HttpOnly`, so page scripts can't.
- **Malformed values** (edited by hand, or from an older version) count as empty: they're overwritten on the next call, or deleted if there's nothing to save. They never cause an error.
- **Size:** a cookie's name and value can't be more than 4096 bytes together. The cookies are added in the order you list them; one that doesn't fit is left out of the keeper (it's still reflected, just not restorable), and later ones that fit are still saved. Three Google cookies take about 200 bytes. It takes several cookies near the 1024-character value limit to reach it.
- **Attributes:** `HttpOnly`, `Path=/`, `SameSite=Lax`, `Secure` over https, `Max-Age` from `keeper.maxAgeDays` (default 400 days), and `Domain` from `keeper.domain`; without it, the **first `restore` cookie's `domain`**, so the keeper reaches the same hosts as the cookies it restores; without that, `SID_COOKIE_DOMAIN`, else host-only.
- **Refreshed on every call:** the worker sets it on every `/_sid/sync` or `/_sid/v1` call where it has something to keep, so its expiry moves forward with each visit, like the cookies it keeps.
- With no `restore` cookie configured, no keeper is set, and a left-over one is deleted.

### One keeper or a backup per cookie: `keeper.mode`

By default (`"master"`), one keeper cookie holds every saved value. With `"keeper": { "mode": "per-cookie" }`, each `restore` cookie gets its own `HttpOnly` backup instead: `_ga` is backed up in `_ga_backup`, with its value as is (`keeper.suffix` changes `_backup`).

| | One keeper (`master`, default) | A backup per cookie (`per-cookie`) |
| --- | --- | --- |
| Size | All values share 4096 bytes | Each backup has its own 4096 |
| Request size | One extra cookie | One extra cookie per `restore` cookie |
| Format | base64url JSON | The value as is, byte for byte |
| A corrupted backup | Loses every saved value | Loses only that one |
| In DevTools | Opaque | Readable |

Pick `per-cookie` when you restore cookies whose values together approach 4096 bytes, or want to see the backups plainly; otherwise one keeper keeps requests smaller. The backups follow the same rules as the keeper: `HttpOnly` (unlike Stape's, which page scripts can read), refreshed on every call, `Max-Age` from `keeper.maxAgeDays`, `Domain` from `keeper.domain` (else each cookie's own `domain`), deleted when storage isn't allowed and on `/_sid/optout`.

**Switching is safe.** The worker reads both forms: after a switch, it restores from whichever the browser has, writes the configured form, and deletes the other.

## Which value wins: `prefer`

A `restore` cookie can be in the request **and** in the keeper with a different value. That happens when Safari deleted the cookie and the page's script minted a new one before the worker was called: gtag.js does it with `_ga` when it loads first. Each `restore` cookie's `prefer` setting says which value is kept:

| `prefer` | The request carries the cookie and the keeper has another value | Use it for |
| --- | --- | --- |
| `"browser"` (default) | The browser's value wins: it's set again and replaces the saved one. | Cookies whose owner may change them on purpose. This is how the keeper has always worked. |
| `"backup"` | The saved value wins: it's set over the browser's, whatever that is, and stays saved. | Identifiers that should never change once set, like a vendor's ID in [the example above](#make-prebidjss-unified-id-sticky-and-server-set). |
| `"older"` | Whichever was **created first** wins, read from the creation time in the value. On a tie, or if either value doesn't have the expected format, the browser's value wins, as with `"browser"`. | `_ga` and `_gcl_au`, which carry the time they were minted. |

In every mode, a cookie missing from the request is restored from the keeper, and the browser's value is saved when the keeper has nothing for it. A value that wins is set **byte for byte** with the cookie's configured attributes: the worker compares values, it never changes them. Nothing is restored when the worker may not store the SharedID ([consent](#consent-and-opt-out)), and the keeper is deleted then, as always.

**Example, `older`.** The keeper has `_ga=GA1.1.1234567890.1700000000` (created November 2023). Safari deleted `_ga`, and gtag.js minted `GA1.1.555555555.1750000000` (June 2025) before the page called `/_sid/v1`:

```http
Cookie: _ga=GA1.1.555555555.1750000000; _sid_keep=eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAifQ
```

The saved value is older, so it's restored, and the keeper keeps it:

```http
Set-Cookie: _ga=GA1.1.1234567890.1700000000; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _sid_keep=eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAifQ; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

With `"prefer": "browser"`, the same request gets `_ga=GA1.1.555555555.1750000000` back and a keeper holding that new value. With `"backup"`, it gets the saved value, as with `older`; but `backup` would also restore it if the browser's `_ga` were the older one.

**Caveats:**
- **It fixes later page views, not the current one.** By the time the page calls `/_sid/v1`, a script that minted a new value has already used it: gtag.js has sent the page view's hits with the new client ID. The restored cookie is what gtag reads from the next page view on. To keep the ID on the current page view too, call `/_sid/v1` before the script loads ([timing](#timing-gtagjs-reads-_ga-when-it-loads)).
- **`backup` overrides the cookie's owner.** If the script resets its cookie on purpose (a new client ID after the user asked for one, or its own opt-out marker), `backup` puts the old value back on the next call (Prebid.js's pixel or `/_sid/v1`), for as long as the keeper has it. That's why it isn't the default. `older` does the same for a deliberate reset that writes a newer value.
- **The creation time comes from the visitor's clock.** gtag writes it with the browser's time. A value more than a day in the future (by the worker's clock) doesn't count as parsed, so the browser's value wins. A clock that's behind can make a new value look older than the saved one; then the new value wins, as it would by default.

**Formats `older` reads.** Each value must match its format exactly, and the creation time must be 10 digits of Unix seconds:

| `format` | Value | Assumed for the cookie named |
| --- | --- | --- |
| `"ga"` | `GA1.<d>.<random>.<seconds>`, where `<d>` is the cookie domain's depth: `GA1.1.…` (gtag.js) and `GA1.2.…` (older analytics.js) both match. | `_ga` |
| `"gcl_au"` | `1.<d>.<random>.<seconds>` | `_gcl_au` |
| `"gcl_aw"` | `GCL.<seconds>.<click ID>`; the time is the ad click's | `_gcl_aw` |

The format comes from the cookie's exact name. For a cookie gtag writes under another name (its `cookie_prefix` setting, such as `site_ga`), set `"format"`. `"prefer": "older"` on any other cookie without `"format"` is a settings error, since there would be nothing to compare. Other cookies, like `pbjs-unifiedid` or a UUID, don't carry their creation time; use `"browser"` or `"backup"` for them. The `_ga_<container>` session cookies aren't in the `"ga"` format.

## Response

The module only sets cookies, so it adds nothing to the payload, and its status is `empty` whether or not it reflected anything. With `SID_MODULES=reflect` and a request carrying `pbjs-unifiedid`:

```http
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
Cache-Control: no-store
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure; HttpOnly
Set-Cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
```

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [{ "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }],
  "ext": { "modules": { "reflect": { "ms": 0, "status": "empty" } } }
}
```

With the [Google configuration](#configuration), a request carrying `_ga` and `_gcl_au` (`Cookie: _ga=GA1.1.1234567890.1700000000; _gcl_au=1.1.987654321.1700000000`) gets, after the SharedID cookies:

```http
Set-Cookie: _ga=GA1.1.1234567890.1700000000; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _gcl_au=1.1.987654321.1700000000; Max-Age=7776000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _sid_keep=eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAiLCJfZ2NsX2F1IjoiMS4xLjk4NzY1NDMyMS4xNzAwMDAwMDAwIn0; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

A week later Safari has deleted `_ga` and `_gcl_au`; the request carries only the keeper (`Cookie: _sid_keep=eyJfZ2Ei…`), and gets the same three `Set-Cookie` headers: both cookies are restored, and the keeper is refreshed. The payload is the same as above in both cases.

With `Sec-GPC: 1`, the same requests get no cookies but a deletion of the keeper, if they carried one, and the same `"status": "empty"`:

```http
Set-Cookie: _sid_keep=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

`ext.modules.reflect.status` is:
- `empty`: the normal status. Check the `Set-Cookie` headers to see what was reflected or restored.
- `error`: the settings are invalid, or name a cookie the worker reserves. Nothing is reflected, and no details are given.

On `/_sid/sync`, the same cookies come with Prebid.js's pixel, and `X-SharedID-Modules` gives the status instead of the payload. With the configuration in [Turning it on](#turning-it-on) plus `_ga` with `restore`, and `SID_COOKIE_DOMAIN=.example.com`:

```http
HTTP/1.1 200 OK
Content-Type: image/gif
Content-Length: 43
Cache-Control: private, max-age=86400
X-Robots-Tag: noindex
X-SharedID-Modules: reflect=empty
X-SharedID-Source: cookie
Set-Cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
Set-Cookie: _ga=GA1.1.1234567890.1700000000; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _sid_keep=eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAifQ; Max-Age=34560000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

The payload doesn't say which cookies were reflected or restored. The payload's `ortb2` goes to bidders, and a list of your cookie names doesn't belong there; the `Set-Cookie` headers already show it.

## Consent and opt-out

Reflecting or restoring a cookie extends how long an identifier is stored on the visitor's device, so the module follows the same rules as the SharedID itself. It reflects and restores **only when the worker would set `_pubcid`**, and so **not** when there's:
- the SharedID opt-out cookie (`_pubcid_optout`);
- Global Privacy Control (`Sec-GPC: 1`);
- `coppa=1`;
- a TC string that doesn't give the SharedID's consent (publisher mode: the publisher TC segment needs Purpose 1, and one of Purposes 2 to 10; vendor mode: see [Consent and opt-out](../../../docs/consent.md));
- GDPR applying (`gdpr=1`, or a visitor in the EU, the rest of the EEA, the UK or Turkey) without a TC string.

The response's `X-SharedID-Status: denied: <reason>` header shows which.

**The configured cookies are never deleted on `/_sid/sync` or `/_sid/v1`.** They belong to other scripts, which have their own consent handling and sometimes store their own opt-out state in them. When consent is missing, the module just stops extending them, and they expire on their original schedule.

**The keeper is deleted on `/_sid/sync` and `/_sid/v1` when consent is missing,** if the browser has one. It's the worker's own store of identifiers, so it follows the rule that denied consent deletes the worker's ID cookies, as it does for `_pubcid` and `_pubcid_sv`. Nothing is restored afterwards, even when consent comes back, until the cookies are saved again.

**After a withdrawal or an opt-out, nothing saved before it is restored.** When the request carries the revocation marker, `_pubcid_rv`, which the page leaves when consent is withdrawn ([Consent and opt-out](../../../docs/consent.md#never-restored-across-a-withdrawal)), the module treats the keeper and backups as empty, whatever `prefer` says. It deletes the keeper and backups the browser sent, on every domain they could be on (with `"domain": "auto"`, the host and each domain above it; on a fixed domain, host-only too), then reflects and saves the cookies the browser sends now. On a call it doesn't run on (`SID_SYNC_MODULES` leaves it out of `/_sid/sync`, say), the worker deletes the keeper and backups itself. The keeper lasts up to 400 days, so the page sets the marker for 400 days ([snippet](../../../docs/prebid.md#when-the-visitor-withdraws-consent-or-opts-out-leave-the-revocation-marker)): a marker that expires first would let the keeper be restored.

**On `/_sid/optout`,** a configured cookie is deleted only if you set `"deleteOnOptOut": true` for it. It's deleted with the configured `Domain` and `HttpOnly`, and only if the browser sent it. The keeper is always deleted (if the browser sent it). This works whether or not `reflect` is in `SID_MODULES`, as long as its settings are still in `SID_MODULE_CONFIG`. Leave `deleteOnOptOut` `false` (the default) unless you're sure the cookie's owner expects it: deleting a cookie that holds an opt-out marker would undo that opt-out.

## Vendor opt-out markers

Some vendors write their opt-out into the same cookie that otherwise holds their ID. Reflecting or restoring that cookie would make the opt-out durable, or put an old ID back over it. So for these cookie names the module reads the value, and when any copy the browser sends is the vendor's opt-out, it sets nothing for that cookie: no reflection, no restore, whatever `prefer` says, and with `restore` the saved value is dropped from the keeper (a per-cookie backup is deleted). The cookie itself isn't deleted; it's the vendor's, and it expires on the vendor's schedule.

| Cookie | Written by | Opt-out marker |
| --- | --- | --- |
| `id5id` | Prebid.js's ID5 module, with cookie storage | `0`, or ID5's answer (JSON, percent-encoded or not, maybe per partner under `pbjs`) with `universal_uid` `"0"` or `privacy.id5_consent: false` |
| `__uid_2` | The UID2 SDK | JSON, percent-encoded or not, with `status` `"optout"` |

The names must match exactly. Values of other cookies are never read.

## Settings

All in `SID_MODULE_CONFIG.reflect`. Unknown keys, wrong types and out-of-range values make the module an `error`.

| Key | | |
| --- | --- | --- |
| `cookies` | required | 1 to 10 entries, below. |
| `cookies[].name` | required | The cookie's name, exactly (names are case-sensitive). At most 64 characters, no spaces or `=`. Listed once. |
| `cookies[].maxAgeDays` | required | The new lifetime in days, a whole number from 1 to 400 (Chrome caps cookies at 400). |
| `cookies[].domain` | optional | Your registrable domain, such as `example.com`, without a leading dot (the cookie gets `Domain=.example.com`), `host-only` for a cookie without a `Domain`, or `auto` for the domain Prebid.js reports (`cookie_domain`), else host-only. Default: `SID_COOKIE_DOMAIN`. |
| `cookies[].httpOnly` | optional | `true` adds `HttpOnly`. Default `false`. |
| `cookies[].deleteOnOptOut` | optional | `true` deletes the cookie on `/_sid/optout`. Default `false`. |
| `cookies[].restore` | optional | `true` saves the cookie in the keeper and restores it when the browser no longer has it. Default `false`. |
| `cookies[].prefer` | optional | With `"restore": true`: which value wins when the browser sends the cookie and the keeper has another, `"browser"`, `"backup"` or `"older"`. See [Which value wins](#which-value-wins-prefer). Default `"browser"`. |
| `cookies[].format` | optional | With `"prefer": "older"`: the value's format, `"ga"`, `"gcl_au"` or `"gcl_aw"`. Default: from the name (`_ga`, `_gcl_au`, `_gcl_aw`); required for other names. |
| `keeper` | optional | The keeper cookie's settings, below. Leave it out to use the defaults. |
| `keeper.cookie` | optional | The keeper's name. Default `_sid_keep`. Same rules as `cookies[].name`, and not one of the configured cookies. |
| `keeper.maxAgeDays` | optional | The keeper's lifetime in days, 1 to 400. Default `400`. |
| `keeper.domain` | optional | As `cookies[].domain`. Default: the first `restore` cookie's `domain`, else `SID_COOKIE_DOMAIN`. |

These names can't be reflected: `_pubcid`, `_pubcid_sv` and `_pubcid_optout` (the worker sets them itself), `ts-ec` (the `ec` module's cookie, which isn't refreshed by design) and `euconsent-v2` (consent records keep the lifetime the CMP gives them). If you renamed the SharedID cookies with `SID_COOKIE_NAME`, `SID_RECOVERY_COOKIE` or `SID_OPTOUT_COOKIE`, those names are refused too, at request time, as an `error`. The same goes for the keeper's name.

There are no secrets.

## When it runs: `/_sid/sync` and `/_sid/v1`

The module runs on both routes, with the same rules:

- **`/_sid/sync`**, Prebid.js's `pixelUrl`. With `extend: true`, Prebid.js calls it on page views, so cookies are refreshed, saved and restored **with no code on your page**. The response is still the 1×1 GIF; only the cookies and an `X-SharedID-Modules: reflect=…` header are added.
- **`/_sid/v1`**, when your page calls it: for the payload (the `fetch` snippet in [Configure Prebid.js](../../../docs/prebid.md#module-output-_sidv1)), or early in the page to restore a cookie before its script reads it ([the timing caveat](#timing-gtagjs-reads-_ga-when-it-loads)).

**The sync response is cached.** A browser keeps a successful `/_sid/sync` response for `SID_SYNC_CACHE_SECONDS` (default `86400`, a day) and doesn't call the worker again until it expires, so from Prebid.js's pixel the module runs about once a day per browser. That's enough to keep a cookie from expiring, and a cookie Safari deleted after 7 days without a visit is restored on the visitor's first page view back, since the cached response has expired by then. A cookie deleted some other way is restored when the cache next expires, or on the next `/_sid/v1` call. To run it more often, lower `SID_SYNC_CACHE_SECONDS` (`3600` for hourly; `0` for every page view, at the cost of a worker request on every page view).

- To reflect a cookie, the request has to carry it: a call made before the script that writes the cookie has run picks it up on the next call. On a visitor's first page view the cookie may not exist yet.
- To keep `reflect` off `/_sid/sync`, set `SID_SYNC_MODULES` to the modules you do want there, or `none`.

## Using it in code

```ts
import { createHandler, resolveConfig } from '@sharedid-edge/core';
import { reflectModule } from '@sharedid-edge/module-reflect';

const handler = createHandler({ config: resolveConfig(env), modules: [reflectModule] });
```

Other exports:
- `reflectModuleConfig(config)`: parses and validates the settings, with the keeper's defaults applied; throws a `TypeError` on invalid ones.
- `rawCookieValue(header, name)`: a cookie's value exactly as the `Cookie` header carries it (the first, when the name repeats), and `rawCookieValues(header, name)` every value in header order.
- `isReflectable(value)`: whether a value can be set again unchanged.
- `encodeKeeper(entries, maxLength)` and `decodeKeeper(value)`: the keeper's value format. `decodeKeeper` never throws.
- `cookieTimestamp(format, value, nowSeconds)`: the creation time `prefer: "older"` reads from a value, or `undefined`. Never throws.
- The types `ReflectModuleConfig`, `ReflectedCookie`, `KeeperSettings`, `KeeperPreference` and `TimestampFormat`.
- `RESERVED_COOKIE_NAMES`, `MAX_REFLECTED_COOKIES`, `MAX_REFLECTED_VALUE_LENGTH`, `MAX_REFLECT_AGE_DAYS`, `DEFAULT_KEEPER_COOKIE`, `DEFAULT_KEEPER_AGE_DAYS`, `MAX_KEEPER_COOKIE_BYTES`.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `ext.modules.reflect` is missing | `reflect` isn't in `SID_MODULES`. |
| `ext.modules.reflect.status` is `error` | The settings are invalid: check the JSON, that each entry has `name` and `maxAgeDays` (1 to 400), that `domain` has no leading dot, that no name is reserved or listed twice, and that `keeper` has only `cookie`, `maxAgeDays` and `domain`, with a name that isn't also in `cookies`. `prefer` other than `"browser"` needs `"restore": true`; `"older"` needs a cookie named `_ga`, `_gcl_au` or `_gcl_aw`, or a `format`; `format` is only for `"older"`. |
| No `Set-Cookie` on `/_sid/sync` | The response came from the browser's cache ("(disk cache)" in the Network panel): the module runs again when it expires (`SID_SYNC_CACHE_SECONDS`). Or `X-SharedID-Modules` is missing or doesn't list `reflect`: it isn't in `SID_MODULES`, or `SID_SYNC_MODULES` leaves it out. |
| No `Set-Cookie` for the cookie | The request didn't carry it (check the cookie is written before Prebid.js's pixel call or your `/_sid/v1` call, and that `/_sid/*` is on a host the cookie's domain covers); or its value is quoted, too long or has characters that can't be copied; or storage isn't allowed: see `X-SharedID-Status`. |
| Two cookies of the same name in the browser | The configured `domain` doesn't match the original's. See [Match the original cookie's attributes](#match-the-original-cookies-attributes). Delete the stray copy once (developer tools), then fix the setting. |
| The page's script can't read the cookie any more | `httpOnly` is `true`. Set it to `false`. |
| The cookie still expires after 7 days in Safari | Run `verify-deployment` (see your platform's README): the endpoint's IP addresses probably don't match the site's, so Safari still caps it. Or neither Prebid.js's pixel call (`pixelUrl` with `extend: true`) nor a `/_sid/v1` call reaches the worker. |
| No `_sid_keep` cookie | No cookie has `"restore": true`; or none of them was in the request yet; or storage isn't allowed (the keeper is then deleted). |
| A deleted cookie isn't restored | The keeper didn't have it: it was never in a `/_sid/sync` or `/_sid/v1` request with storage allowed, or it didn't fit in 4096 bytes, or the keeper was deleted by an opt-out or missing consent (or expired). Or the page's script wrote a new value before the worker was called: with the default `"prefer": "browser"`, a present value wins. See [Which value wins](#which-value-wins-prefer). |
| A new `_ga` in Safari after a week, even with `restore` | gtag.js loaded before the worker was called (Prebid.js's pixel call usually comes after gtag.js) and minted a new one. Set `"prefer": "older"` on `_ga` to restore the old one from the next page view, and call `/_sid/v1` before gtag.js to keep it on the first one too; see [the timing caveat](#timing-gtagjs-reads-_ga-when-it-loads). |
| `"prefer": "older"` keeps the new `_ga` | The values don't both match the [`ga` format](#which-value-wins-prefer) (a renamed cookie needs `"format"`), the new value's time is more than a day ahead of the worker's clock, or the visitor's clock was behind when gtag minted it. The browser's value wins then. |
| A cookie's owner reset it, and the old value came back | `"prefer": "backup"` (or `"older"`, for a newer value) restores the saved value over any new one. Use `"browser"` for cookies their owner changes on purpose. |
| No `Set-Cookie` for a cookie on Azure Functions, and the log says it "cannot preserve multiple raw Set-Cookie headers" | The Functions host can set only one cookie per response whose value has characters other than letters, digits, `-`, `.`, `_` and `~`; a second is left out rather than changed. See [the Azure adapter](../../adapters/azure-functions/README.md#cookie-values). |
| `_sid_keep` is deleted on every call | Storage isn't allowed (see `X-SharedID-Status`), or no cookie has `restore` any more. |