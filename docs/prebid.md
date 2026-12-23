# Configure Prebid.js

Deploy SharedID Edge first (see [Pick your platform](../README.md#pick-your-platform)). Deploying it changes nothing on your pages until Prebid.js calls it.

SharedID Edge works with the unmodified `sharedIdSystem` module. Build Prebid.js with `userId` and `sharedIdSystem`, and set `pixelUrl` to the sync route on your own host:

```js
pbjs.setConfig({
  userSync: {
    userIds: [{
      name: 'sharedId',
      params: {
        pixelUrl: '/_sid/sync',   // same host as the page
        extend: true,             // re-sync on later visits to refresh the cookie
        pixelConsent: true        // send the page's consent with it (Prebid.js 11.53+)
      },
      storage: {
        type: 'cookie',
        name: '_pubcid',          // must match SID_COOKIE_NAME
        expires: 365
      }
    }]
  }
});
```

- **`extend: true`** makes Prebid.js call `pixelUrl` on later visits too, which refreshes the cookie's lifetime. The response is cached privately by the browser for a day (`SID_SYNC_CACHE_SECONDS`), so a frequent visitor triggers at most about one request a day. Cookie-only modules such as `reflect` and `ec` also run on these calls; see [Modules on `/_sid/sync`](modules.md#modules-on-_sidsync). Your other user IDs can ride on the same call: the [`reflect` module](../packages/modules/reflect/README.md) makes Prebid.js's Unified ID (`pbjs-unifiedid`) and LiveIntent's (`_lc2_fpi`) server-set too, so Safari doesn't cap them. See [Walkthrough: make your Prebid.js user IDs sticky](../packages/modules/reflect/README.md#walkthrough-make-your-prebidjs-user-ids-sticky).
- **`storage.serverSet: true` on every other user ID whose cookie a server keeps** (Prebid.js 11.60.0 and later): each cookie you reflect with `reflect`, and any ID cookie your own server sets or renews. Without it, the User ID module rewrites the cookie from page script whenever it fetches or extends the ID, even when the value hasn't changed (a consent change, `refreshInSeconds`), which makes a server-set cookie script-set again, and Safari caps that at 7 days. With it, an unchanged value isn't written again, only its bookkeeping (`<name>_cst`, `<name>_last`); a new or changed ID is still written. It applies to cookie storage only, and only to modules whose cookie the User ID module stores; a module that writes its own cookies honours it only if it says so (Lotame Panorama ID does, for `_cc_id` and `panoramaId`, from Prebid.js 11.56.0). Set it only where a server really renews the cookie: with it, page script no longer extends the cookie's expiry when the value is unchanged. The [Unified ID walkthrough](../packages/modules/reflect/README.md#make-prebidjss-unified-id-sticky-and-server-set) shows it in place.
- **`pixelConsent: true`** (Prebid.js 11.53.0 and later, [prebid/Prebid.js#16233](https://github.com/prebid/Prebid.js/pull/16233)) adds the consent Prebid.js has to each `pixelUrl` call, after `id`: `gdpr` (`1` or `0`, when your CMP says whether GDPR applies), `gdpr_consent` (the TC string), `us_privacy`, `gpp` and `gpp_sid`, each only when it has a value, and from 11.55.0, with Prebid.js's `consentManagementGcm` module, Google Consent Mode's signals the page set (`gcm_ad_storage`, `gcm_analytics_storage`, `gcm_ad_user_data`, `gcm_ad_personalization`, each `granted` or `denied`). The worker then decides with exactly the consent Prebid.js used, from the same consent management modules: a CMP that keeps the TC string out of cookies works, a GPP-only CMP reaches the opt-in [`gpp` module](../packages/modules/gpp/README.md), Consent Mode denials reach the opt-in [`gcm` module](../packages/modules/gcm/README.md) (without it, the worker ignores them; see [Google Consent Mode](consent.md)), and `gdprApplies` from your CMP overrides the visitor's location (`gdpr=0` outside GDPR, `gdpr=1` inside). A `gdpr_consent` parameter wins over the `euconsent-v2` cookie. **We recommend it.** Without it, or on older Prebid.js versions, the sync carries no consent and the worker reads only the `euconsent-v2` cookie and the visitor's location (see [Consent and opt-out](consent.md)). Turn on Prebid.js's consent management module for your CMP (`consentManagementTcf`, `consentManagementGpp`, `consentManagementUsp`, `consentManagementGcm`), or there's nothing to send.
- **`pixelCookieDomain: true`** (also 11.53.0) adds `cookie_domain`, the domain Prebid.js writes `_pubcid` on. With `SID_COOKIE_DOMAIN=auto`, the worker uses it when it is the request's host or a parent of it; a fixed `SID_COOKIE_DOMAIN` takes precedence. See [Cookie domain `auto`](#cookie-domain-auto).
- **`storage.type` must be `cookie`**, so the page and the worker share the ID. `html5` (localStorage) won't pick up the server's cookie.
- **The cookie's name and domain must match on both sides.** `SID_COOKIE_NAME` is `storage.name` (`_pubcid` here). `SID_COOKIE_DOMAIN` (required) is the domain Prebid.js writes the cookie on. `sharedIdSystem` picks the highest domain it can set a cookie on, so that's normally your registrable domain: `example.com` for a site on `www.example.com`. To check, look at `_pubcid`'s Domain in your browser's developer tools on a page without the worker. With a different domain, the browser keeps two `_pubcid` cookies, and Prebid.js and the worker each read their own (see [Troubleshooting](troubleshooting.md)).
- **With `storageControl` in Prebid.js 11.48.0 or earlier** (fixed in 11.49.0), `sharedIdSystem` can't find the registrable domain: `storageControl` blocks the probe cookie it uses (`_gd…_sharedId`), which those releases don't disclose, so it writes `_pubcid` host-only. Prebid.js [#16156](https://github.com/prebid/Prebid.js/pull/16156), in 11.49.0, fixes that. On older versions, either leave `storageControl` out or set its `enforcement` to `off`, or set `SID_COOKIE_DOMAIN=host-only` to match.
- If Prebid.js runs on a different subdomain than the route, set `pixelUrl` to an absolute URL on a host under the cookie's domain (`SID_COOKIE_DOMAIN`).

### Cookie domain `auto`

With Prebid.js 11.53.0 or later, `pixelCookieDomain: true` makes `sharedIdSystem` tell the worker which domain it writes `_pubcid` on, so a deployment set to `SID_COOKIE_DOMAIN=auto` can match it without being told ([Cookie domain `auto`](configuration.md#cookie-domain-auto)):

```js
params: {
  pixelUrl: '/_sid/sync',
  extend: true,
  pixelCookieDomain: true   // adds &cookie_domain=example.com to the pixelUrl request
}
```

It's harmless with a fixed `SID_COOKIE_DOMAIN`, which wins over `cookie_domain`. Without it, a deployment on `auto` sets host-only cookies, which don't match the `_pubcid` Prebid.js writes on your registrable domain.

**Fixed in Prebid.js: `getUserIdsAsync()` didn't resolve with `extend: true`.** The fix, [prebid/Prebid.js#16135](https://github.com/prebid/Prebid.js/pull/16135), is in Prebid.js 11.49.0. In 11.48.0 and earlier, with `extend: true` and `pixelUrl`, `pbjs.getUserIdsAsync()` doesn't resolve on visits after the first, because `sharedIdSystem`'s extend callback never signals completion. Cookies aren't affected, but code that awaits `getUserIdsAsync()` hangs, and with `auctionDelay` above 0 every auction waits the full delay. On those versions, keep `auctionDelay` at 0 with `extend: true` and `pixelUrl`.

**Fixed in Prebid.js: the first visit's cookie was rewritten by script.** The fix, [prebid/Prebid.js#16136](https://github.com/prebid/Prebid.js/pull/16136), is in Prebid.js 11.49.0. In 11.48.0 and earlier, on a first visit, `sharedIdSystem` mints an ID, calls `pixelUrl`, and when the pixel loads it stores the ID again with `document.cookie`, straight after the worker's `Set-Cookie`. That makes the cookie script-set again, so Safari's 7-day cap applies to it until the next sync re-sets it from the server (with `extend: true`, the next visit after `SID_SYNC_CACHE_SECONDS`). The `HttpOnly` recovery copy (`_pubcid_sv`) isn't affected, so if Safari clears the cookie in the meantime, the next sync restores the original ID. The same rewrite also puts back a cookie the worker deleted for GPC, COPPA or denied consent, until the next sync deletes it again. On those versions, no configuration avoids the rewrite.

## Calling the worker yourself: check the opt-out first

After a visitor opts out, nothing on the page should call the worker. Prebid.js's SharedID module already doesn't: it reads `_pubcid_optout` from the cookie **or** local storage, and then mints no ID, calls no `pixelUrl`, and sends no `pubcid.org` EID. Any script of yours that calls `/_sid/v1` (or `/_sid/sync`) must check the same, and skip the call:

```js
// Prebid.js's SharedID opt-out, in a cookie or local storage. After it, don't call the worker.
function sidOptedOut() {
  if (document.cookie.split(';').some(c => c.trim().startsWith('_pubcid_optout='))) return true;
  try {
    return localStorage.getItem('_pubcid_optout') !== null;
  } catch (e) {
    return false;
  }
}
```

The snippets below and in [server-side GTM](sgtm.md#option-a-add-the-sharedid-to-ga4-events-on-the-page) use it. An opt-out set only in local storage never reaches the worker, so the page is the only place it can be honoured. The one call to make after an opt-out is the opt-out itself: your privacy page's link to `/_sid/optout`. See [Consent and opt-out](consent.md).

### When the visitor withdraws consent or opts out: leave the revocation marker

Script can delete `_pubcid`, but not the worker's `HttpOnly` recovery copy, `_pubcid_sv`, or the copies the [`reflect` module](../packages/modules/reflect/README.md) keeps. They're inert while nothing calls the worker, but if the visitor later opts back in or consents again, the next sync would restore the old ID from them. So when consent is withdrawn, or on an opt-out written by script, delete `_pubcid` and set the revocation marker `_pubcid_rv` on the same domain (`SID_COOKIE_DOMAIN`), for 400 days. That's the longest any of the copies can last (`SID_MAX_AGE_DAYS` and the `reflect` keeper's `maxAgeDays` are at most 400, and the keeper's default is 400), so the marker outlives them all. Don't shorten it to `SID_MAX_AGE_DAYS`: a keeper or backup that outlives the marker would be restored. Don't call the worker:

```js
// From your CMP's withdrawal callback, or next to an opt-out set by script. 'example.com' is SID_COOKIE_DOMAIN.
function sidRevoke() {
  const attributes = '; Path=/; Domain=example.com; SameSite=Lax; Secure';
  document.cookie = '_pubcid=; Max-Age=0' + attributes;
  document.cookie = '_pubcid_rv=1; Max-Age=' + 400 * 86400 + attributes;   // the longest any copy lasts
  try { localStorage.removeItem('_pubcid'); localStorage.removeItem('_pubcid_exp'); } catch (e) {}
}
```

At the worker's next natural call, the marker makes it delete the old copies instead of restoring them: with consent, it keeps the new ID Prebid.js minted since, or mints one; without consent, it deletes everything. Then it deletes the marker. If nothing calls the worker again, the old copies stay unread until they expire. The [`/_sid/optout` link](consent.md) needs no marker: it deletes the copies itself. See [Consent and opt-out](consent.md#never-restored-across-a-withdrawal).

**Browsers that cap script-written cookies** (Safari keeps them for at most 7 days) may drop the marker before the next call. After that, a sync would restore the old ID. Where that matters, offer the `/_sid/optout` link, whose opt-out cookie is set by the server.

## Module output: `/_sid/v1`

The SharedID itself needs nothing more. Modules that return data (see [Modules](modules.md)) put it in the `/_sid/v1` payload, as an OpenRTB `ortb2` fragment (the whole payload is in [Responses](responses.md#get-_sidv1-the-id-and-the-modules-output)). On the page, merge it into Prebid.js's first-party data before the auction:

```js
if (!sidOptedOut()) {   // see "Calling the worker yourself" above
  fetch('/_sid/v1', { credentials: 'include' })
    .then(response => response.json())
    .then(payload => {
      if (payload.ortb2) pbjs.que.push(() => pbjs.mergeConfig({ ortb2: payload.ortb2 }));
    })
    .catch(() => {});
}
```

To read `/_sid/v1` from a page on another origin, list that origin in `SID_ALLOWED_ORIGINS` (see [Responses](responses.md#get-_sidv1-the-id-and-the-modules-output)).

## IDs from vendor modules: `eids`

Vendor modules that fetch an ID server-to-server, [`id5`](../packages/vendor-modules/id5/README.md) and [`intentiq`](../packages/vendor-modules/intentiq/README.md), put it in the payload's `eids`, in OpenRTB's `user.ext.eids` shape, next to the SharedID's own `pubcid.org` EID. Prebid.js's SharedID module already sends `pubcid.org`; pass the others to Prebid.js as first-party data, so every bidder gets them in `user.ext.eids`:

```js
if (!sidOptedOut()) {   // see "Calling the worker yourself" above
  fetch('/_sid/v1', { credentials: 'include' })
    .then(response => response.json())
    .then(payload => {
      const eids = (payload.eids || []).filter(eid => eid.source !== 'pubcid.org');
      pbjs.que.push(() => {
        if (payload.ortb2) pbjs.mergeConfig({ ortb2: payload.ortb2 });
        if (eids.length > 0) pbjs.mergeConfig({ ortb2: { user: { ext: { eids } } } });
      });
    })
    .catch(() => {});
}
```

Make the call before the auction starts (or delay the auction for it, as with any other first-party data), and keep the vendor's own Prebid.js User ID submodule off for the same vendor, or bidders may get its IDs twice. The worker caches each vendor's answer in the visitor's own `HttpOnly` cookie, so most page views answer without a call to the vendor.

## Encrypted client IP: Google Publisher Tag and Prebid Server

The opt-in [`encrypted-ip` module](../packages/modules/encrypted-ip/README.md) returns the visitor's IP address encrypted (HPKE, [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)) to each recipient you configure, in the payload's `eip`, not in `ortb2`: every bidder gets `ortb2`, and each value is for one recipient only.

**Google Publisher Tag** takes `eip.google.value` as its [publisher-provided IP address](https://developers.google.com/publisher-tag/guides/unmasked-ip/publisher-provided#encrypt_ip_address) (encrypted to [Google's key](https://www.gstatic.com/real-ip/ip_enc_key.json)). Call `googletag.setConfig({ ipAddress })` before `enableServices`, `display` or `refresh`: it only affects later ad requests. With Prebid.js and GPT on the same page, one `/_sid/v1` request serves both: start it early, apply its `ortb2` to Prebid.js and its `eip.google` to GPT, and hold the first ad request until it answers or a short timeout passes:

```js
// After an opt-out, no call: see "Calling the worker yourself" above.
const sid = sidOptedOut() ? Promise.resolve({}) : Promise.race([
  fetch('/_sid/v1', { credentials: 'include' }).then(response => response.json()),
  new Promise(resolve => setTimeout(resolve, 300, {}))
]).catch(() => ({}));

pbjs.que.push(async () => {
  const payload = await sid;
  if (payload.ortb2) pbjs.mergeConfig({ ortb2: payload.ortb2 });
  // … pbjs.requestBids(…), then googletag.pubads().refresh() as usual
});

googletag.cmd.push(async () => {
  const payload = await sid;
  const ipAddress = payload.eip?.google?.value;
  if (ipAddress) googletag.setConfig({ ipAddress });   // before enableServices, display and refresh
  googletag.enableServices();
});
```

To check, filter the browser's Network tab for `/gampad/ads`: its `ips` parameter carries the value, URL-encoded.

**Prebid Server (experimental)** would take `eip.pbs[<host>].value` as `device.ext.prebid.eip`, decrypt it with its own key into `device.ip` or `device.ipv6`, and mask it under its usual privacy rules ([prebid/prebid-server#5106](https://github.com/prebid/prebid-server/issues/5106)). Values are keyed by the host of each `s2sConfig` endpoint, so a page with several Prebid Server hosts sends each its own. Prebid.js doesn't send it yet: [prebid/Prebid.js#16281](https://github.com/prebid/Prebid.js/issues/16281) proposes that the `sharedIdEdge` RTD module read `eip.pbs` from `/_sid/v1` and send each value to its Prebid Server host only, never to client-side bidders. Until then, don't put it in `pbjs.mergeConfig({ ortb2 })`, which every bidder would get. Neither proposal has shipped; the field name may change.
