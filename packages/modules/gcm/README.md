# @sharedid-edge/module-gcm

The `gcm` module for [SharedID Edge](../../../README.md): **Google Consent Mode v2 denials** for the SharedID and the other modules. It reads the `gcm_*` parameters Prebid.js sends with the SharedID sync. When the visitor has **denied `ad_storage`**, the worker sets no SharedID and deletes an existing one, as for Global Privacy Control. When they've **denied `ad_user_data` or `ad_personalization`**, the worker sends no precise location or detailed device data, forwards nothing and runs no vendor modules.

The worker itself doesn't read Consent Mode. **Without this module, the `gcm_*` parameters are ignored,** as a GPP string is without the [`gpp` module](../gpp/README.md). The module is a **consent provider** for `ad_storage` (see [Consent providers](../../../spec/SPEC.md#consent-providers)) and gives **consent restrictions** for the other signals (see [Consent restrictions](../../../spec/SPEC.md#consent-restrictions)). It adds nothing to the payload.

**It's opt-in at build time.** Unlike the built-in modules, it isn't in the default builds: you add it to yours (below), then list it in `SID_MODULES`. The default builds don't carry it, nor the code in core that runs it.

## Contents

- [How Consent Mode reaches the worker](#how-consent-mode-reaches-the-worker)
- [Turning it on](#turning-it-on)
- [Consent rules](#consent-rules)
- [Responses](#responses)
- [Size](#size)
- [Using it in code](#using-it-in-code)
- [Troubleshooting](#troubleshooting)

## How Consent Mode reaches the worker

Consent Mode's state lives in the page (`gtag('consent', …)`), so the worker sees it only when the request carries it: one query parameter per signal, `gcm_ad_storage`, `gcm_analytics_storage`, `gcm_ad_user_data` and `gcm_ad_personalization`, each `granted` or `denied`.

- **Prebid.js's SharedID pixel** (`pixelUrl`, the `/_sid/sync` call) with `pixelConsent: true`, in Prebid.js 11.55.0 and later, adds them when its `consentManagementGcm` module is on and the page has set the signal. See [Configure Prebid.js](../../../docs/prebid.md). With `ad_storage` denied, Prebid.js's `gcmControl` stops the SharedID module, so there's no sync; the worker then sees the denial only on your own calls.
- **Your own calls** to `/_sid/v1` or `/_sid/sync`: add the parameters yourself, from the consent state your page sets.

  ```js
  // The consent state your page gave gtag('consent', …), say from your CMP.
  const state = { ad_storage: 'denied', ad_user_data: 'granted', ad_personalization: 'granted' };
  const query = Object.entries(state).map(([signal, value]) => `gcm_${signal}=${value}`).join('&');
  fetch(`/_sid/v1?${query}`, { credentials: 'include' });
  ```

Google's own `gcs` and `gcd` tag parameters aren't read, and neither is the page's `dataLayer`, which never reaches the worker.

## Turning it on

1. **Add it to your build,** as `@sharedid-edge/module-gcm#gcmModule`:

   | Platform | Build |
   | --- | --- |
   | Cloudflare Worker | In `packages/adapters/cloudflare`: `node ../../../scripts/module-list.mjs .sharedid-modules --worker --module @sharedid-edge/module-gcm#gcmModule`, then `npx wrangler deploy .sharedid-modules/worker.ts` in place of `npm run deploy`. Don't add it to `src/index.ts` and use `npm run deploy`: that build leaves consent modules out. |
   | Cloudflare Snippet | Nothing to add: the Snippet bundles the modules `SID_MODULES` lists, `gcm` included. See the [Snippet section](../../adapters/cloudflare/README.md#worker-or-snippet). |
   | AWS Lambda, Vercel, Azure Functions, Google Cloud, Akamai, Fastly | `npm run bundle -w @sharedid-edge/<adapter> -- --module @sharedid-edge/module-gcm#gcmModule` in place of `npm run bundle` (Fastly: then `npm run wasm`). With `cmp` or `gpp` too, repeat `--module`. |
   | Node.js | `SID_MODULE_PACKAGES=@sharedid-edge/module-gcm#gcmModule`, with the package installed next to the server. |

2. **List it** in `SID_MODULES`. It has no settings:

   ```jsonc
   "vars": {
     "SID_MODULES": "gcm"            // with others: "gcm,ip,reflect"
   }
   ```

   Where another consent module also denies storage, the first in `SID_MODULES` gives the reason.

3. **Check** with `ad_storage` denied:

   ```sh
   curl -sI 'https://www.example.com/_sid/sync?gcm_ad_storage=denied' | grep -i x-sharedid-status
   # x-sharedid-status: denied: gcm: ad_storage denied
   ```

## Consent rules

**Only `denied` counts.** A signal is denied when a parameter for it says `denied` (a signal sent twice is denied if either copy says so). `granted`, any other value or a missing parameter changes nothing: **a grant never allows anything.** Where GDPR applies and there's no TC string, a visitor with every signal granted still gets no SharedID. A TC string, GPC, COPPA, a US Privacy opt-out of sale or the opt-out cookie that denies still denies. A denial applies wherever the visitor is, and whatever the TC string, GPP string or another consent module says.

| Denied | What the worker does | Reason |
| --- | --- | --- |
| `ad_storage` | No SharedID, and existing ID cookies deleted, as with GPC. No other consent module's grant lifts it. Modules that follow the storage decision (`reflect`, `clickid`, `encrypted-ip`) store and send nothing; `ec` deletes `ts-ec`. Modules that declare TCF Purpose 1 don't run (`tag-gateway`, `id5`, `intentiq`), so nothing is forwarded. | `X-SharedID-Status: denied: gcm: ad_storage denied` |
| `ad_user_data` | No precise location (`ip`, `geo`'s precise fields, `encrypted-ip`, the client IP and location `tag-gateway` would forward). No high-entropy device data from `ua`. Nothing forwarded and no vendor lookups, even anonymously under GPC. Vendor modules (`id5`, `intentiq`) and modules declaring Purpose 7 don't run, and vendor modules' caches are deleted. `vendor-ids` returns no EIDs. `clickid` stores nothing; `ec` returns no EID. | `gcm: ad_user_data denied` |
| `ad_personalization` | Vendor modules and modules declaring Purposes 3 or 4 don't run, and vendor modules' caches are deleted, so no vendor ID is added; `vendor-ids` returns none either. `ec` returns no EID. | `gcm: ad_personalization denied` |
| `analytics_storage` | Nothing | |

This follows Prebid.js's `gcmControl` defaults (`ad_storage` for device access; `ad_user_data` for EIDs, first-party data and precise location; `ad_personalization` for enriched EIDs) and Google's mapping of TCF purposes to Consent Mode (Purpose 1 to `ad_storage`, 7 to `ad_user_data`, 3 and 4 to `ad_personalization`). A Consent Mode denial therefore applies wherever the matching TCF denial does.

**The SharedID follows `ad_storage` alone.** A visitor who grants `ad_storage` and denies `ad_personalization` keeps their SharedID, and Prebid.js's `gcmControl` decides what bidders receive.

**What it doesn't cover:**

- `analytics_storage`. The `reflect` keeper follows the storage decision, so `ad_storage` denied stops it, but it doesn't read `analytics_storage`. If you reflect Google Analytics' `_ga`, see [its consent notes](../reflect/README.md#consent-and-opt-out).
- A grant as consent: an explicit `ad_storage` grant never stands in for a missing TC string.

## Responses

The module adds nothing to the payload. On `/_sid/v1` it reports `empty`:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [{ "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }],
  "ext": { "modules": { "gcm": { "ms": 0, "status": "empty" } } }
}
```

With `ad_storage` denied, `X-SharedID-Status: denied: gcm: ad_storage denied` and no `sharedid`. With `ad_user_data` denied, the modules it rules out say so:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [{ "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }],
  "ext": { "modules": { "gcm": { "ms": 0, "status": "empty" }, "ip": { "ms": 0, "status": "empty" }, "id5": { "ms": 0, "status": "skipped", "reason": "gcm: ad_user_data denied" } } }
}
```

A forwarding module's path answers `X-SharedID-Forwarding: blocked: gcm: ad_user_data denied` (or `ad_storage`), and forwards nothing.

## Size

Measured with this repository's build:

- **The module:** 0.8 KB minified, 0.5 KB gzipped.
- **A Snippet** with `SID_MODULES: "gcm"`: 24.1 KB minified, 2.0 KB more than core alone, of the Snippet's 32 KB. That's the module, core's consent-provider code (which `cmp` and `gpp` need too) and core's code for consent restrictions, about 0.8 KB, which only Snippets with this module carry. With `ua` or `tag-gateway` as well, it fits only when built with `--no-tcf` ([What fits in a Snippet](../../adapters/cloudflare/README.md#what-fits-in-a-snippet)).
- **A Lambda bundle with it:** 2.9 KB more gzipped than the default bundle (the module, and core's code for consent modules and forwarding, which default builds leave out).

The default builds, and Snippets without the module, don't change. Your build reports its own size: `npm run bundle` prints the gzipped size, and the Snippet build its size by part.

## Using it in code

```ts
import { createHandler, resolveConfig } from '@sharedid-edge/core';
import { builtInModules } from '@sharedid-edge/modules';
import { gcmDenied, gcmModule, gcmRestrictions } from '@sharedid-edge/module-gcm';

const handler = createHandler({ config: resolveConfig(env), modules: [...builtInModules, gcmModule] });

// The parts on their own: the denied signals, and the restrictions they give.
const denied = gcmDenied(new URLSearchParams('gcm_ad_user_data=denied'));   // Set { 'ad_user_data' }
const restrictions = gcmRestrictions(denied);   // { userData: 'ad_user_data denied', vendors: 'ad_user_data denied', purposes: { 7: 'ad_user_data denied' } }, the other purposes undefined
```

## Troubleshooting

- **`ext.modules.gcm` is `skipped`, `not installed`:** your build doesn't have the module. Add it (step 1), and check you deployed that build.
- **Nothing changes for visitors who denied:** the request doesn't carry the `gcm_*` parameters. Prebid.js adds them only with `pixelConsent: true`, Prebid.js 11.55.0 or later and its `consentManagementGcm` module; check the sync's query string in the browser's network panel. Your own calls must add them.
- **No sync at all with `ad_storage` denied:** that's Prebid.js's `gcmControl` stopping the SharedID module. The ID cookies the worker set earlier stay until a call that carries the denial (your own `/_sid/v1` call), the opt-out, or their expiry.
- **`granted` doesn't allow the SharedID for an EU visitor:** intended. Consent Mode grants never stand in for a TC string; see [Consent and opt-out](../../../docs/consent.md).
- **`DENIED` or `0` changes nothing:** only the exact value `denied` counts.
