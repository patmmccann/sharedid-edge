# @sharedid-edge/module-intentiq

> **⚠ This module forwards data to `be-api-s2s.intentiq.com`, `be-api-s2s-gdpr.intentiq.com` or `be-api-s2s-apac.intentiq.com`** (IntentIQ's API, over the public internet; one of them, chosen by the `region` setting). It's **off unless you add it to your build, list it in `SID_MODULES` and give it your IntentIQ partner token.**
>
> - **What is sent:** one `GET` to `/profiles_engine/ProfilesEngineServlet`, whose query has your partner token (`dpi`), the visitor's **full IP address** (`ip` for IPv4, `ipv6` for IPv6, from your platform, never from the request's headers, and only a routable public address), the browser's **user agent** (`uas`), your site's host name (`ref`), the visitor's **SharedID** as a first-party ID (`pcid`, with `idtype`), IntentIQ's own ID from the visitor's cache cookie when it has one (`iiquid`), the consent signals the request carries (`gdpr`, `us_privacy`, `gpp`, `gpp_sid`) and IntentIQ's fixed request constants (`at`, `mi`, `pt`, `dpn`, `srvrReq`); the TC string goes in a `gdpr-consent` header. No other cookie, header or page URL.
> - **To which host:** `be-api-s2s.intentiq.com` (`region` `us`, the default), `be-api-s2s-gdpr.intentiq.com` (`eu`) or `be-api-s2s-apac.intentiq.com` (`apac`). There's no setting that names a host, and core refuses any other.
> - **When:** on `/_sid/v1` and `/_sid/sync`, only when the visitor has no cached answer from IntentIQ that's still fresh (IntentIQ's TTL, at most `cacheSeconds`, 12 hours by default), within a time limit (`timeoutMs`, 300 ms by default).
> - **Under which consent conditions:** **nothing at all** is sent with the SharedID opt-out cookie, Global Privacy Control, a COPPA request (`coppa=1`), a `us_privacy` opt-out of sale, a US opt-out in the GPP string, a consent provider's denial (`cmp`, `gpp`, `gcm`), whenever the SharedID itself may not be stored, where GDPR applies without a TC string, or with a TC string (wherever the visitor is) that can't be read or doesn't give **IntentIQ (TCF vendor 1323)** consent, with consent for Purpose 1 and consent or legitimate interest for one of Purposes 2 to 10. The IP address also needs the precise-location rules the [`ip`](../../modules/ip/README.md) module follows (with a TC string, opt-in to Special Feature 1); without it, nothing is sent. IntentIQ may use the IP address, user agent and SharedID to find or match the visitor's IDs: the IDs come from IntentIQ, never from this project.
> - **Why the public internet:** IntentIQ's API runs only there; there's no co-located alternative.
>
> `ext.modules.intentiq.forwards` on `/_sid/v1` says whether this visitor's data may be sent, and nothing about it. Nothing is logged or kept, apart from IntentIQ's answer in the visitor's own `HttpOnly` cookie.

The `intentiq` module for [SharedID Edge](../../../README.md): [IntentIQ](https://www.intentiq.com)'s IDs, fetched server-to-server by your edge worker and returned as EIDs in the `/_sid/v1` payload. The worker gives IntentIQ what its browser integration has trouble keeping in browsers that cap or wipe script storage: the visitor's IP address and user agent on every call, and a stable first-party ID (the server-set SharedID).

**It needs your own IntentIQ partner token and agreement with IntentIQ.** The module calls IntentIQ's API with your partner token, so you need an IntentIQ account and its OK to call the server-to-server API. Written from public sources, not by IntentIQ: IntentIQ's Prebid Server module ([prebid/prebid-server-java#4548](https://github.com/prebid/prebid-server-java/pull/4548), `extra/modules/intentiq-identity`), which calls the same endpoint, and Prebid.js's `intentIqIdSystem` (for `cttl`, `isOptedOut` and the `idtype` values). IntentIQ's own API documentation (https://s2s.documents.intentiq.com/) needs a login. **Confirm the request with IntentIQ for your partner account** (see [To confirm with IntentIQ](#to-confirm-with-intentiq)). It's tested against a stub of IntentIQ's API (see [How it's tested](#how-its-tested)); it hasn't been run against IntentIQ itself yet.

## Contents

- [Turning it on](#turning-it-on)
- [What it does](#what-it-does)
- [The request](#the-request)
- [The cookie](#the-cookie)
- [Response](#response)
- [Using the EIDs in Prebid.js](#using-the-eids-in-prebidjs)
- [Consent and opt-out](#consent-and-opt-out)
- [Settings and secret](#settings-and-secret)
- [Platforms](#platforms)
- [Size](#size)
- [Using it in code](#using-it-in-code)
- [How it's tested](#how-its-tested)
- [To confirm with IntentIQ](#to-confirm-with-intentiq)
- [Troubleshooting](#troubleshooting)

## Turning it on

`intentiq` is a [vendor module](../README.md), maintained by the project. It isn't built into the adapters: you add it to your build, then list it in `SID_MODULES` with your partner token. Until then, `SID_MODULES=intentiq` only reports it as `skipped` (`not installed`).

1. **Add it to your build,** as `@sharedid-edge/module-intentiq#intentiqModule`:

   | Platform | How |
   | --- | --- |
   | Cloudflare Worker | In `packages/adapters/cloudflare`: `node ../../../scripts/module-list.mjs .sharedid-modules --worker --module @sharedid-edge/module-intentiq#intentiqModule`, and deploy with `npx wrangler deploy .sharedid-modules/worker.ts` in step 5 |
   | AWS Lambda, Vercel, Google Cloud | `npm run bundle -w @sharedid-edge/<adapter> -- --module @sharedid-edge/module-intentiq#intentiqModule` in place of `npm run bundle` |
   | Node.js server | `SID_MODULE_PACKAGES=@sharedid-edge/module-intentiq#intentiqModule` |
   | Lambda@Edge, Azure Functions, Akamai, Fastly, Cloudflare Snippet | Not available: see [Platforms](#platforms) |

2. **Raise `SID_MODULE_TIMEOUT_MS`.** Core stops waiting for a module after `SID_MODULE_TIMEOUT_MS`, 50 ms by default, which is shorter than a round trip to IntentIQ. Set it above the module's `timeoutMs` (300 ms by default), for example to `400`. The request to IntentIQ never waits longer than four fifths of `SID_MODULE_TIMEOUT_MS`.

3. **Set the partner token as a secret,** never in `SID_MODULE_CONFIG` (it's sent to IntentIQ as `dpi` and nowhere else):

   ```sh
   # Cloudflare: the value is JSON, {"intentiq":{"partner":"<your partner token>"}}
   npm exec -w @sharedid-edge/cloudflare -- wrangler secret put SID_MODULE_SECRETS
   ```

   On the other platforms, set `SID_MODULE_SECRETS` as the platform's secret (the Node.js server also reads `SID_MODULE_SECRETS_FILE`). If another module has secrets too, they share the one JSON object: `{"intentiq":{"partner":"…"},"ec":{…}}`.

4. **Enable the module,** in `packages/adapters/cloudflare/wrangler.jsonc` (with your region: `us`, `eu` or `apac`, as IntentIQ tells you):

   ```jsonc
   "vars": {
     "SID_MODULES": "intentiq",
     "SID_MODULE_TIMEOUT_MS": "400",
     "SID_MODULE_CONFIG": "{\"intentiq\":{\"region\":\"us\",\"domain\":\"example.com\"}}"
   }
   ```

5. **Deploy,** then check from a browser on your site (the module needs a real visitor's IP address and user agent):

   ```sh
   curl -s https://www.example.com/_sid/v1 -A 'Mozilla/5.0' | jq .ext.modules.intentiq
   # { "ms": 120, "status": "ok", "forwards": true }
   ```

6. **On the page,** pass the EIDs to Prebid.js: see [Using the EIDs in Prebid.js](#using-the-eids-in-prebidjs).

## What it does

On each `/_sid/v1` or `/_sid/sync` request (on `/_sid/sync` only its cookie is used; there's no payload):

| Situation | Request to IntentIQ | Cookie | Payload |
| --- | --- | --- | --- |
| Opt-out, GPC, COPPA, denied consent, a US opt-out, GDPR without a TC string (see [Consent](#consent-and-opt-out)) | none | deletes `sid_intentiq` | nothing from IntentIQ |
| A cached answer that's still fresh | none | unchanged | the cached EIDs (none for a cached "no IDs" or opt-out) |
| No cache, or the cache has expired | one | the new answer | IntentIQ's EIDs |
| IntentIQ answers without IDs (`data: ""`) | the one above | "no IDs" for IntentIQ's TTL (`cttl`), or 2 minutes | nothing from IntentIQ |
| IntentIQ answers with its opt-out (`isOptedOut: true`) | the one above | an opt-out marker, no IDs, for IntentIQ's TTL or `cacheSeconds` | nothing from IntentIQ |
| IntentIQ answers with an error or something unusable | the one above | asks again in 10 minutes | nothing from IntentIQ |
| IntentIQ doesn't answer within `timeoutMs`, or the network fails | the one above, abandoned | unchanged | nothing from IntentIQ |
| No routable client IP, no user agent, or consent rules out a full IP address | none | unchanged | nothing from IntentIQ |

Expired EIDs are never returned: IntentIQ's resolved IDs change, so the module keeps to IntentIQ's TTL. The module never delays a response by more than `timeoutMs`: the IntentIQ EIDs are simply missing from that response, and the next request tries again.

`/_sid/optout` deletes the cache cookie too, whether or not `intentiq` is in `SID_MODULES`.

**After a withdrawal, the cache isn't used.** When the request carries the revocation marker, `_pubcid_rv`, which the page leaves when consent is withdrawn ([Consent and opt-out](../../../docs/consent.md#never-restored-across-a-withdrawal)), the cache is from before the withdrawal: the module deletes it (on a fixed domain, host-only too, in case one is left from a host-only setup), never returns its EIDs or sends IntentIQ's ID from it as `iiquid`, and asks IntentIQ afresh (or returns nothing when it can't). On a call it doesn't run on (`SID_SYNC_MODULES` leaves it out of `/_sid/sync`, say), the worker deletes the cache itself.

## The request

As IntentIQ's Prebid Server module sends it ([prebid/prebid-server-java#4548](https://github.com/prebid/prebid-server-java/pull/4548), `IntentiqIdentityProcessedAuctionRequestHook`), with the visitor's own data in place of the bid request's:

```text
GET https://be-api-s2s.intentiq.com/profiles_engine/ProfilesEngineServlet
    ?at=39&mi=10&dpi=<partner token>&pt=17&dpn=1&srvrReq=true
    &ip=203.0.114.7
    &uas=Mozilla%2F5.0%20…
    &ref=www.example.com
    &pcid=c29cb2ae-769d-42f6-891a-f53cadee823d&idtype=0
    &iiquid=<IntentIQ's ID from the cache>
    &gdpr=1&us_privacy=1YNN&gpp=<the GPP string>&gpp_sid=2%2C7
gdpr-consent: <the TC string>
```

- `at`, `mi`, `pt`, `dpn` and `srvrReq` are IntentIQ's constants for a server-side resolution request, as its Prebid Server module sends them. That module also sends `source=pbjv` (Prebid Server Java); this one sends no `source`.
- `ip` is a routable IPv4 address; a routable IPv6 address goes as `ipv6` instead, never as `ip`. An IPv4-mapped IPv6 address is sent as IPv4. A private, loopback, link-local, shared (CGNAT), reserved or documentation address is never sent, and without a routable address the module sends nothing (IntentIQ would otherwise see your worker's address).
- `ref` is the host name the request came to: your site, as the Prebid Server module sends the bid request's `site.domain`.
- `pcid` is the visitor's SharedID, sent only when there is one and every consent check above has passed, with `idtype` from the `idtype` setting: `0` by default (prebid/Prebid.js#16364's meaning, "the partner's own first-party user ID"), or `3` (the earlier documentation's "first-party ID"). See [To confirm with IntentIQ](#to-confirm-with-intentiq).
- `iiquid` is the first ID of an `intentiq.com` EID in the visitor's cache cookie, sent on a refresh, as the Prebid Server module sends one from the bid request's `user.eids`.
- `gdpr` is `1` when GDPR applies, `0` when it doesn't, and left out when that's unknown; `us_privacy`, `gpp` and `gpp_sid` only when the request has them. The TC string goes in the `gdpr-consent` header, as the Prebid Server module sends it ("per the GDPR S2S guide").
- Nothing else: no `uh` (client hints; the Prebid Server module builds them from OpenRTB's `device.sua`), and no other ID.

**The answer** used: `data.eids` (at most 8 EIDs, 3 UIDs each, checked; IntentIQ sends `data` as `""` when it has none; `pubcid.org` and `sharedid.org` are left out, since SharedID Edge returns the SharedID itself), `cttl` (IntentIQ's TTL, in milliseconds, as Prebid.js's IntentIQ module and its Prebid Server module read it) and `isOptedOut`. `tc` (the termination cause) and `abTestUuid` (for IntentIQ's impression reports) are ignored: reporting is out of scope.

## The cookie

`sid_intentiq`, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, with `domain` from the settings (else `SID_COOKIE_DOMAIN`). It holds IntentIQ's answer as percent-encoded JSON: `r`, when to ask again (now plus IntentIQ's `cttl`, at most `cacheSeconds`); `k`, what IntentIQ answered (`id`, `none`, `optout` or `error`); and `e`, the EIDs. The EIDs are returned only until `r`; the cookie keeps them 7 days longer only so IntentIQ's own ID can go back as `iiquid` on the next refresh. An answer too large for the cookie (over 3 KB) is cached without its last EIDs (`intentiq.com` first). Deleted on any denial, and at `/_sid/optout`.

Prebid.js's IntentIQ module keeps its own data in the browser's storage, which a server can't write, so the EIDs come from `/_sid/v1` instead.

## Response

With `SID_MODULES=intentiq`, a `/_sid/v1` call that gets IDs from IntentIQ (IntentIQ's sources and IDs vary by partner):

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] },
    { "source": "intentiq.com", "uids": [{ "id": "<IntentIQ's ID>", "atype": 1 }] }
  ],
  "ext": { "modules": { "intentiq": { "ms": 118, "status": "ok", "forwards": true } } }
}
```

When IntentIQ has no IDs for the visitor, or opted them out, `eids` has only the SharedID's and the status is `empty`. With Global Privacy Control (nothing sent, and an existing cache deleted):

```json
{
  "v": 1,
  "eids": [],
  "ext": { "modules": { "intentiq": { "ms": 0, "status": "empty", "forwards": false } } }
}
```

Where GDPR applies without IntentIQ's vendor consent, core skips the module and deletes its cookie:

```json
{ "ext": { "modules": { "intentiq": { "ms": 0, "status": "skipped", "reason": "tcf: no consent for vendor 1323" } } } }
```

`ext.modules.intentiq.status` is:
- `ok`: IntentIQ EIDs were returned (fresh or cached).
- `empty`: none: consent rules it out, IntentIQ has no IDs for the visitor or opted them out, IntentIQ answered with an error, the request timed out, or there's no routable client IP or user agent. On `/_sid/sync`, `X-SharedID-Modules: intentiq=ok` when it fetched or used IDs.
- `skipped`, with a reason: where GDPR applies, no TC string, an unreadable one, or no consent for IntentIQ (vendor 1323) or Purpose 1 in it.
- `error`: invalid settings (an unknown setting, a bad `region`, `idtype` or `cacheSeconds`), or no partner token in `SID_MODULE_SECRETS`. No details are given.
- `timeout`: `SID_MODULE_TIMEOUT_MS` is shorter than the round trip (step 2 of [Turning it on](#turning-it-on)).

`forwards` is whether the visitor's data may be sent to IntentIQ on this request (consent, opt-out and GPC), not whether it was.

## Using the EIDs in Prebid.js

The EIDs are in the payload's `eids`. Pass IntentIQ's to Prebid.js as first-party data before the auction, as [Configure Prebid.js](../../../docs/prebid.md#ids-from-vendor-modules-eids) shows:

```js
fetch('/_sid/v1', { credentials: 'include' })
  .then(response => response.json())
  .then(payload => {
    const eids = (payload.eids || []).filter(eid => eid.source !== 'pubcid.org');   // Prebid.js's SharedID module sends pubcid.org itself
    pbjs.que.push(() => {
      if (payload.ortb2) pbjs.mergeConfig({ ortb2: payload.ortb2 });
      if (eids.length > 0) pbjs.mergeConfig({ ortb2: { user: { ext: { eids } } } });
    });
  })
  .catch(() => {});
```

If Prebid.js's own IntentIQ module also runs on the page, bidders may get IntentIQ's IDs twice. Run one or the other per page if your bidders mind.

## Consent and opt-out

**No request, no IDs, and the cache deleted** when there's:
- the SharedID opt-out cookie (`_pubcid_optout`), or a visit to `/_sid/optout`;
- Global Privacy Control (`Sec-GPC: 1`);
- `coppa=1`;
- a `us_privacy` string that opts out of sale (third character `Y`);
- Google Consent Mode's `ad_storage`, `ad_user_data` or `ad_personalization` denied, with the opt-in [`gcm`](../../modules/gcm/README.md) module, wherever the visitor is;
- a US section of the GPP string, listed in `gpp_sid`, that opts out of sale, sharing or targeted advertising (the [`gpp`](../../modules/gpp/README.md) module's rules, applied whether or not that module is in `SID_MODULES`);
- a consent provider's denial (`cmp`, `gpp`, `gcm`), or anything else that denies the SharedID's own storage;
- where GDPR applies, no TC string (IntentIQ refuses such requests, and its Prebid Server module skips them too);
- a TC string, wherever the visitor is, that can't be read, or that lacks **IntentIQ's vendor consent (GVL ID 1323)**, consent for **Purpose 1** in its core segment, or consent or legitimate interest for at least one of **Purposes 2 to 10** (the same test as SharedID's vendor mode). Where GDPR applies, core checks the first two and skips the module (`skipped`); elsewhere the module checks them itself (`empty`).

**IntentIQ's own opt-out:** when IntentIQ answers `isOptedOut: true`, no ID is kept or returned, and IntentIQ isn't asked again until its TTL (or `cacheSeconds`) has passed.

**No request, but the cache is kept,** when the IP address may not be sent: with a TC string without opt-in to Special Feature 1 (precise geolocation), as for the [`ip`](../../modules/ip/README.md) module. Cached EIDs that are still fresh are still returned.

**Where GDPR applies** is core's rule ([consent rules](../../../docs/consent.md)): `gdpr=1`, or, without `gdpr`, a visitor in the EU, the rest of the EEA, the UK or Turkey. The TC string comes from `gdpr_consent` or the CMP's `euconsent-v2` cookie.

## Settings and secret

| Where | Key | | |
| --- | --- | --- | --- |
| `SID_MODULES` | `intentiq` | required | Turns the module on. |
| `SID_MODULE_TIMEOUT_MS` | | raise it | Above `timeoutMs`, such as `400`: the default 50 ms is too short for a round trip to IntentIQ. |
| `SID_MODULE_SECRETS` | `intentiq.partner` | required | Your IntentIQ partner token, sent as `dpi`. 1 to 128 printable characters, no spaces. A secret: never in `SID_MODULE_CONFIG`. |
| `SID_MODULE_CONFIG` | `intentiq.region` | optional | `us` (the default, `be-api-s2s.intentiq.com`), `eu` (`be-api-s2s-gdpr.intentiq.com`) or `apac` (`be-api-s2s-apac.intentiq.com`), as IntentIQ tells you. |
| | `intentiq.timeoutMs` | optional | How long to wait for IntentIQ, 10 to 5000 ms; 300 by default. Never longer than four fifths of `SID_MODULE_TIMEOUT_MS`. |
| | `intentiq.cacheSeconds` | optional | The longest an answer is used, 300 to 86400 seconds; 43200 (12 hours, the Prebid Server module's default) by default. IntentIQ's `cttl` can shorten it, never lengthen it. |
| | `intentiq.idtype` | optional | The `idtype` sent with the SharedID: `0` (the default) or `3`. See [To confirm with IntentIQ](#to-confirm-with-intentiq). |
| | `intentiq.domain` | optional | The cache cookie's domain, such as `example.com` (it gets `Domain=.example.com`), or `auto`. Else `SID_COOKIE_DOMAIN`. |

The module is designed for one partner token per deployment. `SID_HOSTS` can give each site its own `SID_MODULE_CONFIG`, but `SID_MODULE_SECRETS` is the deployment's, so per-publisher partner tokens wait for per-site secrets (#252).

## Platforms

The module sends requests to IntentIQ through core, which only adapters that can reach other hosts provide: the **Cloudflare Worker**, **AWS Lambda**, **Vercel**, **Google Cloud** and the **Node.js server**. **Lambda@Edge, Azure Functions, Akamai and Fastly** refuse it (a 500 on every request, never silently ignored), as they refuse forwarding modules. It can't run in a **Cloudflare Snippet**: a request to IntentIQ alone takes longer than a Snippet's 5 ms, Snippets have no secrets, and vendor modules aren't built into Snippets.

## Size

About 10 KB minified, 4.4 KB gzipped (measured with esbuild, core left out), of which about 1.6 KB gzipped is the `gpp` module's GPP reader and the `ip` module's address helpers, which it shares with `id5` and which your build may already have (`ip` is built in). No data is loaded at start-up, and it keeps nothing in memory between requests. Measure your own build with the adapter's bundle command: its size check prints the bundle's gzipped size.

## Using it in code

```ts
import { createHandler, resolveConfig } from '@sharedid-edge/core';
import { builtInModules } from '@sharedid-edge/modules';
import { intentiqModule } from '@sharedid-edge/module-intentiq';

const handler = createHandler({
  config: resolveConfig(env),   // with SID_MODULE_SECRETS={"intentiq":{"partner":"…"}}
  modules: [...builtInModules, intentiqModule],
  forwardFetch: request => fetch(request)   // the adapters pass this already
});
```

Other exports: `intentiqModuleConfig()` (the settings parser), `intentiqPartner()` (the secret's), `parseIntentiqReply()`, `intentiqRequest()`, `intentiqDenial()`, `readCache()`, `cacheCookieValue()`, and the constants `IIQ_GVLID`, `IIQ_HOSTS`, `IIQ_REGION_HOSTS`, `IIQ_PATH`, `IIQ_EID_SOURCE`, `IIQ_COOKIE`, `IIQ_DEFAULT_CACHE_SECONDS`.

## How it's tested

Against a stub of IntentIQ locally and in CI; never against IntentIQ itself from a pull request ([verification](../../../docs/verification.md#opt-in-and-vendor-modules)).

- **Unit tests** (`test/intentiq.test.ts`) run the module through core's handler against a stub IntentIQ server (core's `forwardFetch`): the exact query and `gdpr-consent` header, IntentIQ's answers (IDs, none, opt-out, errors, timeouts), the TTL and its cap, the cache, `iiquid` from an expired cache, every consent denial, the revocation marker, IPv4, IPv6 and non-routable addresses, and that the partner token never reaches the output.
- **The conformance suite** (`conformance/cases/module-intentiq.json`) runs on every target that can send requests. On the Node.js server and its container image behind nginx (CI's `container` job, no account), IntentIQ is a stub running as its own process or container (`conformance/src/intentiq-stub.ts`), so the server's request to "IntentIQ" really goes over the network. A check script (`conformance/src/intentiq-checks.ts`) then makes requests in turn and reads what the stub received: the partner token, constants, client IP, user agent, site, `pcid` and `idtype`; the cache answering the next request without a second call; nothing sent on GPC, opt-out, COPPA, a `us_privacy` opt-out, GDPR without a TC string or without IntentIQ's vendor consent, with the cache deleted each time; `gdpr=1` and the `gdpr-consent` header with consent; `iiquid` from an expired cache; IntentIQ's opt-out.
- **The browser tests** (`e2e/`) run unmodified Prebid.js against a test server with the module and an in-process stub: the EID in `/_sid/v1`, the `HttpOnly` cache sent back and reused, and no IntentIQ ID when consent is denied or with GPC. The e2e page's results panel has an "IntentIQ ID (server-to-server)" row.
- **Live, against IntentIQ's API** (once IntentIQ agrees and gives a test partner token): a Cloudflare Worker built with the module on `e2e.sharedid.dev/intentiq/` ([`e2e-cloudflare.yml`](../../../.github/workflows/e2e-cloudflare.yml)'s `intentiq` jobs, on `main` only), with the same browser tests (`E2E_MODULES=intentiq`), which accept IntentIQ answering without IDs but fail on a module error. Until the repository has the token, the jobs are skipped with a notice. To turn them on, a maintainer sets:
  - the repository secret **`INTENTIQ_PARTNER_TOKEN`**, IntentIQ's test partner token: `gh secret set INTENTIQ_PARTNER_TOKEN -R patmmccann/sharedid-edge` (it prompts for the value), or Settings → Secrets and variables → Actions → New repository secret;
  - optionally the repository variable **`INTENTIQ_REGION`** (`us`, `eu` or `apac`; `us` when unset): `gh variable set INTENTIQ_REGION -R patmmccann/sharedid-edge --body us`.

  The token reaches the Worker as its `SID_MODULE_SECRETS` secret, uploaded with the deployment, never as a variable or in a log.

Tests point the module at a stub by replacing what's behind core's `fetch`, never with a setting: there's no setting that names a host.

## To confirm with IntentIQ

Written from IntentIQ's public Prebid Server and Prebid.js code, without IntentIQ's involvement. Before production use, confirm with IntentIQ:

- **A test partner token,** and permission to call the API from the project's live tests.
- **`pcid` with a first-party ID.** Whether `ProfilesEngineServlet` resolves on a first-party `pcid` (the SharedID), and with which `idtype`: `0` under prebid/Prebid.js#16364's meaning ("the partner's own first-party user ID"), `3` under the earlier documentation's ("first-party ID"). The Prebid Server module sends only device IDs (`idtype` 4 and 8).
- **The constants for a caller that isn't Prebid Server:** `at=39`, `mi=10`, `pt=17`, `dpn=1`, `srvrReq=true`, and whether IntentIQ wants a `source` value for this integration (Prebid Server Java sends `pbjv`, Prebid.js `pbjs`).
- **The TTL:** that `cttl` is in milliseconds and how long an answer without IDs (and an opt-out) should suppress new requests; the module asks again after 2 minutes without a `cttl`, and caps everything at `cacheSeconds`.
- **`gdpr-consent`, `gdpr` and the US strings:** that the header is how IntentIQ reads the TC string from a server, and the regional host for EU visitors (`region` is one per deployment).

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `ext.modules.intentiq` is missing | `intentiq` isn't in `SID_MODULES`. |
| `status` is `skipped`, `not installed` | The module isn't in your build (step 1). |
| Every request is a 500 | The platform can't send requests to other hosts (Lambda@Edge, Azure, Akamai, Fastly): see [Platforms](#platforms). |
| `status` is `timeout` | `SID_MODULE_TIMEOUT_MS` is too short; set it above `timeoutMs`. |
| `status` is `error` | No `SID_MODULE_SECRETS.intentiq.partner`, or invalid settings: an unknown key (a typo; there's no `endpoint`), a bad `region`, `idtype` or `cacheSeconds`, or a bad `domain`. |
| `status` is `empty` on the first visit, `ok` later | IntentIQ took longer than `timeoutMs`. The next request tries again; raise `timeoutMs` (and `SID_MODULE_TIMEOUT_MS`) if it keeps happening. |
| Always `empty`, `forwards: true` | IntentIQ has no IDs for these visitors, answers with an error (the token, the region, or the request fields: see [To confirm with IntentIQ](#to-confirm-with-intentiq)), or every request times out. Or the visitor's address isn't routable (a private network, a test machine), or there's no user agent. |
| `forwards: false` | Opt-out, GPC, COPPA or missing consent for this visitor. |
| `skipped`, `tcf: no consent for vendor 1323` | The TC string doesn't give IntentIQ consent. |
| Nothing for visitors whose CMP sends a TC string, though IntentIQ has consent | The TC string doesn't opt in to Special Feature 1 (precise geolocation), which a full IP address needs here. |
