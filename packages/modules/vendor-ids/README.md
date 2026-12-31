# @sharedid-edge/module-vendor-ids

The `vendor-ids` module for [SharedID Edge](../../../README.md): it reads the IDs ad tech vendors **already keep in first-party cookies** on your site from the request's `Cookie` header, and returns them from `/_sid/v1` as OpenRTB EIDs next to the SharedID.

It only reads. It makes **no network calls**, sets and deletes no cookies, and creates no ID: when a vendor's cookie isn't there, or holds the vendor's opt-out, that vendor is left out. Each ID is returned only when that vendor's consent allows it ([Consent rules](#consent-rules)).

**It's opt-in at build time.** Unlike the built-in modules, it isn't in the default builds: you add it to yours (below), then list it in `SID_MODULES` with the vendors you want.

## Contents

- [What it's for](#what-its-for)
- [Limits](#limits)
- [Keeping the cookies in Safari: add `reflect`](#keeping-the-cookies-in-safari-add-reflect)
- [Vendors](#vendors)
- [Turning it on](#turning-it-on)
- [Responses](#responses)
- [Consent rules](#consent-rules)
- [Opt-outs](#opt-outs)
- [With Prebid.js on the page](#with-prebidjs-on-the-page)
- [Size](#size)
- [Using it in code](#using-it-in-code)
- [Troubleshooting](#troubleshooting)

## What it's for

On a page running Prebid.js, the User ID modules read each vendor's ID from its first-party cookie and add it to the bid requests as an EID. A bid request built **somewhere else** has no such modules, so the IDs are missing, though the visitor's browser holds them and sends them to your domain:

- **Server-side Google Tag Manager** builds requests on your tagging server ([Using SharedID Edge with server-side GTM](../../../docs/sgtm.md)).
- **Your own server** builds a Prebid Server request, for a page rendered or an ad requested server-side.
- **A page script without those User ID modules** builds a request, for example a lighter setup on some pages.

Each of these already calls `/_sid/v1` for the SharedID; a browser call sends the visitor's cookies along, and a server call forwards the visitor's `Cookie` header. With this module, the same response also carries the vendor IDs those cookies hold, in the shape Prebid.js's User ID modules use. Pass `eids` on as `user.ext.eids`, and the request carries the same IDs a page running those modules would send.

The cookies come from earlier page views: Prebid.js's User ID modules (with cookie storage) or the vendor's own SDK write them on pages of your site. This module carries those IDs over to the requests built elsewhere; it doesn't fetch or create them.

## Limits

- **No cookie, no ID.** It returns only what a cookie on your domain already holds. A visitor who has never loaded a page that runs the vendor's Prebid.js module or SDK has no ID here. A setup with no page-side ID modules at all gets nothing from it; for ID5, the [`id5` vendor module](../../vendor-modules/id5/README.md) fetches the ID server-to-server instead.
- **Cookies only.** IDs Prebid.js keeps in `localStorage` (the default for several modules, including ID5 and UID2) are invisible to the worker. For ID5, set the module's `storage.type` to `cookie` or `cookie&html5`; for UID2, set `params.storage: 'cookie'` (UID2 manages its own storage and doesn't read `storage.type`).
- **It doesn't keep the cookies alive.** It sets no cookies, so it doesn't change their lifetime. Safari caps cookies written by script at 7 days: a visitor who comes back after more than a week usually has no vendor cookie left, and gets no vendor EID until a page writes one again. Add [`reflect`](#keeping-the-cookies-in-safari-add-reflect) for that.
- **No refresh.** An ID is returned as the cookie holds it. An expired UID2 token is skipped, not refreshed; refreshing it is the UID2 SDK's job, or Prebid.js's on the next page view.
- **Only the cookies the request carries.** The cookie must be on a domain the worker's host shares (your registrable domain, as Prebid.js writes them), and a cross-origin `fetch` from a page needs `credentials: 'include'`. A server call must forward the visitor's `Cookie` header.
- **Four vendors.** Criteo, Unified ID, ID5 and UID2 ([Vendors](#vendors)). Yahoo ConnectID isn't read, because its opt-out lives in `localStorage`, where the worker can't see it.
- **Stricter consent than Prebid.js.** Each vendor needs its own TCF vendor consent with any TC string, US opt-outs remove every vendor, and UID2 is never returned with a TC string ([Consent rules](#consent-rules)).
- **Not with Prebid.js's User ID modules on the same request.** They already send these EIDs, so merging this module's output on such a page sends them twice ([With Prebid.js on the page](#with-prebidjs-on-the-page)).
- **Not in the Cloudflare Snippet.** Use a Worker build, or another platform.

## Keeping the cookies in Safari: add `reflect`

The vendor cookies are written by script (`document.cookie`), so Safari deletes them after 7 days, and with them this module's EIDs. The [`reflect`](../reflect/README.md) module fixes that: on each `/_sid/sync` (which Prebid.js calls on page views) and `/_sid/v1`, it sets the cookies you list again in a `Set-Cookie` header, with the same value and a new expiry. They become server-set cookies, which Safari doesn't cap the same way. With `restore`, it also puts a cookie back after Safari has deleted it.

The two modules divide the work: `vendor-ids` returns the IDs, `reflect` keeps the cookies that hold them. `vendor-ids` sets no cookies itself, so that one module owns the cookie rules: the cookie's domain, the vendors' opt-out markers (`reflect` never refreshes or restores an `id5id` or `__uid_2` holding an opt-out), and the worker's storage decision (`reflect` sets nothing when the worker may not store the SharedID). Turn both on and list the vendor's cookies in `reflect`. For Criteo, from `reflect`'s [Criteo walkthrough](../reflect/README.md#make-criteos-id-sticky):

```jsonc
"vars": {
  "SID_MODULES": "vendor-ids,reflect",
  "SID_MODULE_CONFIG": "{\"vendor-ids\":{\"criteo\":{}},\"reflect\":{\"cookies\":[{\"name\":\"cto_bidid\",\"maxAgeDays\":390,\"httpOnly\":false,\"restore\":true},{\"name\":\"cto_bundle\",\"maxAgeDays\":390,\"httpOnly\":false,\"restore\":true}]}}"
}
```

`httpOnly` must be `false`: Prebid.js reads these cookies from script. Match each cookie's domain to where its writer puts it, or the browser keeps two copies; for Unified ID, which Prebid.js writes host-only, follow `reflect`'s [Unified ID walkthrough](../reflect/README.md#make-prebidjss-unified-id-sticky-and-server-set). `vendor-ids` reads the request's `Cookie` header, so a cookie `reflect` restores on one call is returned as an EID from the next.

## Vendors

| Vendor | Setting | Cookies read (default) | Written by | EID `source` | `atype` | TCF vendor ID |
| --- | --- | --- | --- | --- | --- | --- |
| Criteo | `criteo` | `cto_bidid` | Prebid.js's `criteoIdSystem` | `criteo.com` | 1 | 91 |
| Unified ID (The Trade Desk) | `unifiedid` | `pbjs-unifiedid` | Prebid.js's `unifiedIdSystem`, with cookie storage under that name | `adserver.org` | 1 | 21 |
| ID5 | `id5` | `id5id` | Prebid.js's `id5IdSystem`, with cookie storage (`ids.id5id.eid`, or `universal_uid`, at the top level or in a partner's answer under `pbjs`) | `id5-sync.com` | 1 | 131 |
| UID2 | `uid2` | `__uid2_advertising_token`, then `__uid_2` | Prebid.js's `uid2IdSystem` with `params.storage: 'cookie'`; the UID2 SDK with cookie storage | `uidapi.com` | 3 | none |

The `source`, `atype` and `ext` match what Prebid.js's User ID modules put in bid requests: the Unified ID's UID has `ext.rtiPartner` `TDID`, and ID5's has `ext.linkType` when ID5 sent one.

Only cookies reach the worker. A vendor ID that Prebid.js keeps in `localStorage` (the default for several modules, including ID5 and UID2) is invisible to it. For most modules, set `storage.type` to `cookie` (or `cookie&html5`) if you want the ID here; UID2 instead takes `params.storage: 'cookie'`, which writes `__uid2_advertising_token`:

```js
pbjs.setConfig({ userSync: { userIds: [{ name: 'uid2', params: { storage: 'cookie' /* and your token settings */ } }] } });
```

When your Prebid.js configuration uses another storage name, list it in `cookies` (below).

Yahoo ConnectID isn't read: its opt-out is kept in `localStorage` only, where the worker can't see it.

## Turning it on

1. **Add it to your build,** as `@sharedid-edge/module-vendor-ids#vendorIdsModule`:

   | Platform | Build |
   | --- | --- |
   | Cloudflare Worker | In `packages/adapters/cloudflare`: `node ../../../scripts/module-list.mjs .sharedid-modules --worker --module @sharedid-edge/module-vendor-ids#vendorIdsModule`, then `npx wrangler deploy .sharedid-modules/worker.ts` in place of `npm run deploy`. |
   | AWS Lambda, Vercel, Azure Functions, Google Cloud, Akamai, Fastly | `npm run bundle -w @sharedid-edge/<adapter> -- --module @sharedid-edge/module-vendor-ids#vendorIdsModule` in place of `npm run bundle` (Fastly: then `npm run wasm`). |
   | Node.js | `SID_MODULE_PACKAGES=@sharedid-edge/module-vendor-ids#vendorIdsModule`, with the package installed next to the server. |

   The Cloudflare Snippet doesn't bundle it.

2. **List it** in `SID_MODULES`, and name the vendors in `SID_MODULE_CONFIG`. A vendor you don't name is never read. `{}` reads its default cookies; `cookies` lists your own (1 to 5 names, read in order, the first with an ID winning, unless one holds the vendor's opt-out):

   ```jsonc
   "vars": {
     "SID_MODULES": "vendor-ids",
     "SID_MODULE_CONFIG": "{\"vendor-ids\":{\"criteo\":{},\"id5\":{},\"unifiedid\":{\"cookies\":[\"pbjs-unifiedid\"]},\"uid2\":{}}}"
   }
   ```

   Any other key or value (an unknown vendor, an empty or invalid `cookies` list) makes the module an `error` on every request, and it returns nothing.

3. **Check:**

   ```sh
   curl -s https://www.example.com/_sid/v1 -H 'Cookie: cto_bidid=Tc2lEF9kWkM1a1Ywd3hReEJ3VGtPNFZjQWlXSE0lM0QlM0Q' | jq '.eids, .ext.modules["vendor-ids"]'
   ```

## Responses

With every vendor on, outside GDPR, and each vendor's cookie present (IDs shortened):

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] },
    { "source": "criteo.com", "uids": [{ "id": "Tc2lEF9kWkM1a1Yw…", "atype": 1 }] },
    { "source": "adserver.org", "uids": [{ "id": "8a7c1b4e-2d3f-4a5b-9c6d-7e8f9a0b1c2d", "atype": 1, "ext": { "rtiPartner": "TDID" } }] },
    { "source": "id5-sync.com", "uids": [{ "id": "ID5*Xk3…", "atype": 1, "ext": { "linkType": 2 } }] },
    { "source": "uidapi.com", "uids": [{ "id": "AgAAAAVacu1uAxgA…", "atype": 3 }] }
  ],
  "ext": { "modules": { "vendor-ids": { "ms": 0, "status": "ok" } } }
}
```

The vendor EIDs always come in the table's order, after the SharedID's. Pass `eids` on as `user.ext.eids` (server-side GTM, Prebid Server) as you do the SharedID.

With no vendor cookie, an opt-out in every one, or consent ruling them all out, there are no vendor EIDs and the module reports `empty`:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }
  ],
  "ext": { "modules": { "vendor-ids": { "ms": 0, "status": "empty" } } }
}
```

## Consent rules

No vendor ID is returned:

- on opt-out (`_pubcid_optout`), with Global Privacy Control (`Sec-GPC: 1`), for `coppa=1`, or when a consent provider (`cmp`, `gpp`) denies: whenever the worker wouldn't store the SharedID;
- with a US Privacy opt-out of sale (`us_privacy` with `Y` third, or the same in the `usprivacy` cookie);
- with a US opt-out in the GPP string (`gpp`, `gpp_sid`), read with the [`gpp` module's](../gpp/README.md) rules whether or not that module is in `SID_MODULES`, and a US section `gpp_sid` names that can't be read;
- when Google Consent Mode denies `ad_user_data` or `ad_personalization`, with the [`gcm` module](../gcm/README.md) in `SID_MODULES` (or another consent module restricts vendors or TCF Purpose 1);
- where GDPR applies and there's no TC string.

With a TC string, wherever the visitor is, each vendor is checked on its own: its ID is returned only when the TC string gives **that vendor** consent, with consent for Purpose 1 (store and access information on a device) and consent or legitimate interest for at least one of Purposes 2 to 10, in the core segment. One vendor's consent never lets another's ID through. UID2 isn't a TCF vendor, so it's never returned with a TC string.

## Opt-outs

A cookie holding a vendor's opt-out is never returned as an ID, and it rules that vendor out for the request: another of the vendor's cookies (UID2's second cookie, or a name you added in `cookies`) isn't used instead. The browser can send two copies of one cookie (a host-only copy and a domain copy, say): an opt-out in either rules the vendor out too. Opt-outs are:

- `id5id` with `universal_uid` `"0"`, an `ids.id5id` UID of `"0"`, or `privacy.id5_consent` `false`, at the top level or in any partner's answer under `pbjs` (`{"pbjs":{"173":{…}}}`); and an ID5 visitor in an A/B test's control group, to whom Prebid.js doesn't expose the ID either;
- a UID2 `optout` (Prebid.js's `latestToken`, or the SDK's identity or status);
- an all-zero Unified ID (`00000000-0000-0000-0000-000000000000`);
- any cookie whose value is `0`, and a Criteo `criteoId` of `0`.

A value that isn't the vendor's format, or an expired UID2 token, isn't an opt-out: it gives no ID, and the vendor's next cookie is read.

## With Prebid.js on the page

Prebid.js's own User ID modules already send these EIDs. If a page both runs them and merges `/v1`'s `eids` into its configuration, the same IDs appear twice; leave the module out of that page's setup, or don't merge the vendor EIDs. The same applies to the [`id5` vendor module](../../vendor-modules/id5/README.md), which fetches the ID5 ID itself: turn on one of the two for ID5, not both.

## Size

The module is 4.6 KB minified, 2.0 KB gzipped, plus the `gpp` module's decoder it shares (2.4 KB minified). The default builds don't change.

## Using it in code

```ts
import { createHandler, resolveConfig } from '@sharedid-edge/core';
import { builtInModules } from '@sharedid-edge/modules';
import { vendorIdsModule, vendorUid } from '@sharedid-edge/module-vendor-ids';

const handler = createHandler({ config: resolveConfig(env), modules: [...builtInModules, vendorIdsModule] });

// One cookie value on its own: { id, ext? }, OPT_OUT ('optout') for the vendor's opt-out, or undefined for no ID.
vendorUid('id5', encodeURIComponent('{"universal_uid":"0"}'), Date.now());   // 'optout'
```

## Troubleshooting

- **`ext.modules["vendor-ids"]` is `skipped`, `not installed`:** your build doesn't have the module. Add it (step 1), and check you deployed that build.
- **`error`:** the settings are invalid: an unknown vendor, a key other than `cookies`, or a `cookies` list that's empty, too long, repeats a name or has an invalid one.
- **`empty`, though the vendor's ID is on the page:** the ID is in `localStorage`, not a cookie; the cookie has another name (list it in `cookies`); the request didn't carry it (a cross-origin `fetch` needs `credentials: 'include'`, and the cookie must be on a domain the worker's host shares); or consent rules it out. Check `X-SharedID-Status` for a denial that covers every vendor, and the TC string for that vendor's consent.
- **UID2 is missing under a TC string:** intended; UID2 isn't a TCF vendor.
