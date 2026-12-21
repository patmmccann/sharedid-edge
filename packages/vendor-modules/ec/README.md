# @sharedid-edge/module-ec

The `ec` module for [SharedID Edge](../../../README.md): IAB Tech Lab [Trusted Server Edge Cookies](https://iabtechlab.github.io/trusted-server/guide/edge-cookies.html) (`ts-ec`).

It sets the `ts-ec` cookie on the publisher's domain, on Prebid.js's `/_sid/sync` calls on page views as well as on `/_sid/v1`, and returns the Edge Cookie as an EID (source `ts.iabtechlab.com`) in the `/_sid/v1` payload. Publishers who use Trusted Server, or want its identifier, can then run one edge worker for both the SharedID and the EC.

> **This ID is derived from the visitor's IP address.** An EC is `HMAC-SHA256(passphrase, IP)` as 64 hex characters, a dot, and 6 random characters. Everyone behind the same IPv4 address, or the same IPv6 /64, gets the same 64-character prefix, and anyone with the passphrase can test which address an EC came from. That's how Trusted Server defines EC. It's the only IP-derived identifier among the modules this project maintains (vendor modules may add others, marked in the [module index](../../../docs/modules.md#module-index)), so the module is **off unless you turn it on**. The SharedID (`_pubcid`) is unaffected and stays random.

## Contents

- [Turning it on](#turning-it-on)
- [What it does](#what-it-does)
- [The ID](#the-id)
- [The cookie](#the-cookie)
- [Response](#response)
- [Consent and opt-out](#consent-and-opt-out)
- [Settings](#settings)
- [Differences from Trusted Server](#differences-from-trusted-server)
- [Using it in code](#using-it-in-code)
- [Troubleshooting](#troubleshooting)

## Turning it on

`ec` is a [vendor module](../README.md), maintained by the project: it isn't built into the adapters, because its ID is derived from the IP address. You add it to your build, then list it in `SID_MODULES` and give it a passphrase. Until then, `SID_MODULES=ec` only reports it as `skipped` (`not installed`).

1. **Add it to your build,** as `@sharedid-edge/module-ec#ecModule`:

   | Platform | How |
   | --- | --- |
   | Cloudflare Worker | In `packages/adapters/cloudflare`: `node ../../../scripts/module-list.mjs .sharedid-modules --worker --module @sharedid-edge/module-ec#ecModule`, and deploy with `npx wrangler deploy .sharedid-modules/worker.ts` in step 5 |
   | AWS Lambda, Vercel, Azure Functions, Google Cloud | `npm run bundle -w @sharedid-edge/<adapter> -- --module @sharedid-edge/module-ec#ecModule` in place of `npm run bundle` |
   | Node.js server | `SID_MODULE_PACKAGES=@sharedid-edge/module-ec#ecModule` |
   | Cloudflare Snippet | Not available: it needs a secret, and Snippets have none |

   It adds about 1 KB to a bundle, gzipped.

2. **Create a passphrase** of at least 32 bytes, random, and keep it secret. Placeholders from documentation (Trusted Server's, and this project's examples, listed under [Settings](#settings)) are refused. For example:

   ```sh
   openssl rand -hex 32
   ```

   Use the same passphrase as your Trusted Server deployment if you want both to derive the same prefix for the same address.

3. **Store it as a secret.** Put it in `SID_MODULE_SECRETS`, never in `vars`:

   ```sh
   npm exec -w @sharedid-edge/cloudflare -- wrangler secret put SID_MODULE_SECRETS
   # paste: {"ec":{"passphrase":"<your passphrase>"}}
   ```

   For local development, put the same line in `packages/adapters/cloudflare/.dev.vars` (which git ignores) as `SID_MODULE_SECRETS={"ec":{"passphrase":"…"}}`. With the Node.js server, set the `SID_MODULE_SECRETS` environment variable. On AWS Lambda, pass it as the SAM template's `SidModuleSecrets` parameter (see [the Lambda adapter's README](../../adapters/aws-lambda/README.md#secrets)).

4. **Enable the module, and set your domain**, in `packages/adapters/cloudflare/wrangler.jsonc`:

   ```jsonc
   "vars": {
     "SID_MODULES": "ip,ec",                                          // or just "ec"
     "SID_MODULE_CONFIG": "{\"ec\":{\"domain\":\"example.com\"}}"     // cookie gets Domain=.example.com
   }
   ```

5. **Deploy** (on Cloudflare, `npx wrangler deploy .sharedid-modules/worker.ts` in `packages/adapters/cloudflare`), then check:

   ```sh
   curl -si https://www.example.com/_sid/v1 | grep -i '^set-cookie: ts-ec'
   curl -s https://www.example.com/_sid/v1 | jq .ext.modules.ec
   # { "ms": 1, "status": "ok" }
   curl -si https://www.example.com/_sid/sync | grep -i '^x-sharedid-modules\|^set-cookie: ts-ec'
   # x-sharedid-modules: ec=ok
   # set-cookie: ts-ec=…; Max-Age=31536000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
   ```

6. **On the page,** nothing is needed to set the cookie if Prebid.js calls `/_sid/sync` (its `pixelUrl`, with `extend: true`). To send the EC to bidders, merge the `/_sid/v1` payload's `ortb2` into Prebid.js before the auction, as [Configure Prebid.js](../../../docs/prebid.md#module-output-_sidv1) shows. The EC then reaches bidders in `user.ext.eids`, next to the IDs from Prebid.js's User ID modules.

## What it does

On each `/_sid/v1` or `/_sid/sync` request, the module does one of three things (on `/_sid/sync` there's no payload: only the cookie is set or deleted):

| Situation | Cookie | Payload |
| --- | --- | --- |
| Consent allows it and there's no valid `ts-ec` | sets a new `ts-ec` | the new EC as an EID, in `eids` and `ortb2.user.ext.eids` |
| Consent allows it and a valid `ts-ec` exists | none (not refreshed) | the existing EC as an EID, in `eids` and `ortb2.user.ext.eids` |
| The TC string consents to Purpose 1 but not Purpose 4 | sets a new `ts-ec` if there's no valid one | nothing: the EC isn't sent to bidders |
| Consent withdrawn (see below) | deletes `ts-ec` | nothing |
| Consent unclear (GDPR applies without a TC string, or the TC string can't be decoded) | none; an existing `ts-ec` is left alone | nothing |

`/_sid/optout` also deletes `ts-ec`, whether or not `ec` is in `SID_MODULES`.

**On `/_sid/sync`.** Prebid.js calls `/_sid/sync` (its `pixelUrl`) on page views, so the EC is set on page loads, as Trusted Server does, without the page calling `/_sid/v1`. The response stays Prebid.js's 1×1 GIF, with the `ts-ec` cookie and `X-SharedID-Modules: ec=ok` (or `empty`, `error`) added. The browser caches a successful sync for `SID_SYNC_CACHE_SECONDS` (a day by default), so a withdrawal by GPC or missing consent is applied on the next uncached call; an opt-out at `/_sid/optout` deletes `ts-ec` at once. To set the EC only on `/_sid/v1`, set `SID_SYNC_MODULES` without `ec` (or to `none`).

## The ID

```text
7ef915764608ef290d564ff779c8d166ba4aa91189fe6c5c4368ffad938398dc.nZ1GxL
└──────────────── 64 lowercase hex: HMAC-SHA256 ────────────────┘ └ 6 random ┘
```

- **Prefix:** `HMAC-SHA256(key = passphrase, message = normalized IP)`, as lowercase hex.
- **Normalized IP:**
  - IPv4: dotted decimal, for example `192.0.2.77`.
  - IPv6: the first four hextets (the /64), each zero-padded to four lowercase hex digits, with no separators. `2001:db8:85a3:0:8a2e:370:7334:1234` becomes `20010db885a30000`.
  - Addresses in one IPv6 /64 share the prefix, whatever their interface ID: `2001:db8:abcd:1:1111:2222:3333:4444` and `2001:db8:abcd:1:aaaa:bbbb:cccc:dddd` both become `20010db8abcd0001`. So a device that rotates its IPv6 privacy address keeps the prefix.
  - IPv4-mapped IPv6 (`::ffff:192.0.2.77`) is hashed as its IPv4 address (`192.0.2.77`), so a dual-stack client gets the same prefix whether the platform reports its address as IPv4 or mapped. Trusted Server's code would take the mapped address's first four hextets instead, and give every mapped address the same `0000000000000000`, one prefix for all such visitors.
- **Suffix:** 6 characters drawn uniformly from `A-Za-z0-9`.
- **Validation:** only the format is checked (`^[0-9a-f]{64}\.[A-Za-z0-9]{6}$`), as in Trusted Server. The HMAC isn't re-checked against the current IP, so an EC survives the visitor changing networks. A `ts-ec` with another format is replaced.

Test vector, passphrase `conformance-passphrase-0123456789abcdef`:

| Address | Normalized | Prefix |
| --- | --- | --- |
| `192.0.2.77` | `192.0.2.77` | `7ef915764608ef290d564ff779c8d166ba4aa91189fe6c5c4368ffad938398dc` |
| `2001:db8:85a3:0:8a2e:370:7334:1234` | `20010db885a30000` | `53535a5d73a52082fa6be4418fff1ca1f0b3986ac180be1ffbfce280a0db284b` |
| `2001:db8:abcd:1:1111:2222:3333:4444`, `2001:db8:abcd:1:aaaa:bbbb:cccc:dddd` | `20010db8abcd0001` | `884a602db18c75475e9908442a13fa49f8176700b4e3243c5a00bd462c1df852` |
| `::ffff:192.0.2.77` | `192.0.2.77` | `7ef915764608ef290d564ff779c8d166ba4aa91189fe6c5c4368ffad938398dc` |

## The cookie

```http
Set-Cookie: ts-ec=<id>; Max-Age=31536000; Expires=…; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

- **`HttpOnly`:** page scripts can't read it, so it reaches the page only through the `/_sid/v1` payload.
- **One year,** not refreshed on later visits (as in Trusted Server).
- **`Domain`:** `.{domain}` from the module's `domain` setting. `"domain": "auto"` gives the domain Prebid.js reports on the request (`cookie_domain`, sent with `pixelCookieDomain: true`), checked against the host as [`SID_COOKIE_DOMAIN=auto`](../../../docs/configuration.md#cookie-domain-auto) is, else none (host-only). Otherwise `SID_COOKIE_DOMAIN`, otherwise host-only.
- **`Secure`:** only over https, so plain-http local development still works.
- **Deletion:** the same attributes, an empty value, `Max-Age=0` and an `Expires` in 1970.

## Response

With `SID_MODULES=ec`, a first `/_sid/v1` call from `192.0.2.77`:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] },
    { "source": "ts.iabtechlab.com", "uids": [{ "id": "7ef915764608ef290d564ff779c8d166ba4aa91189fe6c5c4368ffad938398dc.nZ1GxL", "atype": 1 }] }
  ],
  "ortb2": { "user": { "ext": { "eids": [{ "source": "ts.iabtechlab.com", "uids": [{ "id": "7ef915764608ef290d564ff779c8d166ba4aa91189fe6c5c4368ffad938398dc.nZ1GxL", "atype": 1 }] }] } } },
  "ext": { "modules": { "ec": { "ms": 1, "status": "ok" } } }
}
```

`ext.modules.ec.status` is:
- `ok`: an EC was returned.
- `empty`: none, because consent rules it out, there's no client IP, or the cookie was only deleted or only set (consent for Purpose 1 without Purpose 4; on `/_sid/sync`, `X-SharedID-Modules: ec=empty` with the `ts-ec` cookie).
- `error`: a missing, short or placeholder passphrase, or an invalid `domain`. No details are given. Withdrawal doesn’t need the passphrase, so even then GPC, COPPA, opt-out and withdrawn consent still delete an existing `ts-ec`.

The EC is returned as an EID with the source `ts.iabtechlab.com` and `atype` 1 (a cookie ID), not as `user.id`. Trusted Server puts the EC in `user.id` of the OpenRTB requests it builds itself, but here the payload is merged into Prebid.js's first-party data, where `user.id` would become every bidder's exchange user ID. That isn't what the field is for. [OpenRTB 2.6](https://github.com/InteractiveAdvertisingBureau/openrtb2.x/blob/main/2.6.md), Object: User, defines it as:

> `id` | string | Exchange-specific ID for the user. Unless prior arrangements have been made between the buyer and the seller directly, the value in this field is expected to be the exchange's user ID from its cookie.

The EC is the publisher's identifier, not an exchange's cookie ID, so it goes in `user.ext.eids`, where IDs from other sources belong. The [OpenRTB implementation guidance, 7.12 ID Match Method Guidance](https://github.com/InteractiveAdvertisingBureau/openrtb2.x/blob/main/implementation.md#712---id-match-method-guidance-) doesn't address `user.id` itself; it sets the same expectation for `user.buyeruid` ("expected to be derived from a real time cookie sync") and sends other IDs to the EIDs. On the EID's `source`, its section 7.12.2 says:

> `source` is the party that defined/created an ID. In the case of universal or alt-IDs, it's the domain of the party who defined/created the ID itself.

The EC is defined by IAB Tech Lab's Trusted Server specification, so the source is a Tech Lab domain: `ts.iabtechlab.com`, for Trusted Server. Trusted Server's code names no EID source for the EC (it only sets `user.id`); the OpenRTB specification, as written, is what this follows. Bidders that want the EC look for it in `user.ext.eids`.

## Consent and opt-out

Trusted Server's rules, applied to the signals SharedID Edge has.

**Withdrawn:** `ts-ec` is deleted and nothing is returned, when there's:
- the SharedID opt-out cookie (`_pubcid_optout`), or a visit to `/_sid/optout`;
- Global Privacy Control (`Sec-GPC: 1`);
- `coppa=1`;
- a `us_privacy` string that opts out of sale (third character `Y`);
- a TC string without consent for TCF **Purpose 1** in its core segment;
- Google Consent Mode's `ad_storage` denied (`gcm_ad_storage=denied`, Purpose 1's counterpart; see [Consent Mode](../../../docs/consent.md)).

**Fail closed:** nothing is set or returned, but an existing `ts-ec` is kept, when:
- GDPR applies (see below) and there's no TC string;
- the TC string can't be decoded.

**Cookie but no EID:** with a TC string that consents to **Purpose 1** but not to **Purpose 4** (use profiles to select personalised advertising), `ts-ec` is set (or kept) as usual, but the EC isn't returned in `eids` or `ortb2.user.ext.eids`, so bidders don't get it. Trusted Server's `gate_eids_by_consent` does the same.

The same happens, wherever the visitor is and whatever the TC string says, when Google Consent Mode denies `ad_personalization` (Purpose 4's counterpart) or `ad_user_data` (`gcm_ad_personalization=denied`, `gcm_ad_user_data=denied`; see [Consent Mode](../../../docs/consent.md)).

**Allowed** otherwise: with a TC string that consents to Purposes 1 and 4, the cookie is set and the EID returned. Outside GDPR with no TC string, both are.

**Where GDPR applies.** The module uses SharedID Edge's own rule ([consent rules](../../../docs/consent.md)): GDPR applies when the request has `gdpr=1`, or, with no `gdpr` parameter, when the visitor is in one of these countries (core's `GDPR_COUNTRY_CODES`), or the platform reports an EU location:
- the 27 EU member states;
- the rest of the EEA: Iceland (`IS`), Liechtenstein (`LI`) and Norway (`NO`);
- the United Kingdom (`GB`), under UK GDPR;
- Turkey (`TR`), whose KVKK SharedID Edge treats as GDPR.

`gdpr=0` means it doesn't apply, wherever the visitor is. The country comes from the platform (on Cloudflare, `request.cf.country`; the other adapters' location headers). The SharedID follows the same rule, so a visitor there with no TC string gets neither `_pubcid` nor an EC.

**Turkey is stricter than Trusted Server,** whose list leaves it out: without a TC string, a visitor in Turkey gets no EC here. If your site has no TCF CMP for Turkish visitors and you've decided their consent is handled otherwise, send `gdpr=0` from the page. **Switzerland isn't in the list,** as in Trusted Server: the Swiss FADP isn't GDPR, so visitors there are handled as outside GDPR. GPC, `us_privacy`, `coppa`, opt-out and any TC string the page does send still apply, and if your site runs a TCF CMP for them, pass `gdpr=1` from the page.

## Settings

| Where | Key | | |
| --- | --- | --- | --- |
| `SID_MODULES` | `ec` | required | Turns the module on. |
| `SID_MODULE_SECRETS` | `ec.passphrase` | required | The HMAC key, at least 32 bytes and random. Set it as a platform secret. Changing it changes the prefix of new ECs only. |

**Placeholder passphrases are refused,** ignoring case, as Trusted Server refuses them: an `error` status, as for a short one, and the setting is named but the value never shown. The list is Trusted Server's (`secret-key`, `secret_key`, `trusted-server`, `trusted-server-placeholder-secret`, `replace-with-random-ec-passphrase`) and this project's examples (`a-local-passphrase-of-at-least-32-characters`, from the Fastly adapter's local `fastly.toml`; `<openssl rand -hex 32>`; `<your passphrase>`). The test vectors' passphrase above is public too: don't deploy it.
| `SID_MODULE_CONFIG` | `ec.domain` | optional | Your registrable domain, such as `example.com`, without a leading dot. The cookie gets `Domain=.example.com`. Or `auto`, for the domain Prebid.js reports on each request, else host-only. |

## Differences from Trusted Server

This module implements the cookie and its ID. It doesn't implement the rest of Trusted Server:

- **When the EC is set:** on Prebid.js's `/_sid/sync` calls on page views (at most once per `SID_SYNC_CACHE_SECONDS` per browser) and on `/_sid/v1` calls, not on every page load proxied through Trusted Server.
- **No server-side state:** no KV identity graph, partner ID sync, pull sync, `/identify` or batch-sync API, `ts-ec-pull-complete` marker, or tombstones.
- **Consent signals:** this worker's (`gdpr`, the TC string, GPC, `us_privacy`, `coppa`), not Trusted Server's per-state jurisdiction lists. GPP isn't decoded yet, and GPC withdraws everywhere, not only in US states. Any TC string counts wherever the visitor is: one without Purpose 1 deletes `ts-ec`, and one that can't be decoded fails closed, where Trusted Server ignores TCF outside regulated jurisdictions. On the other hand, Trusted Server also blocks an EC in US states with privacy laws when there's no privacy signal at all, and when the location is unknown; this module allows it there.
- **No `x-ts-ec` header,** inbound or outbound. Trusted Server's current code doesn't set one either, though its draft spec describes it.

**What matches Trusted Server** (compared with its code at commit [`06e51be`](https://github.com/IABTechLab/trusted-server/tree/06e51be17074475e2dcc5e34b5a249253eff3f57), the baseline for checking drift):
- **GDPR countries:** the EU, the rest of the EEA and the UK, with Switzerland left out ([`geo.rs`](https://github.com/IABTechLab/trusted-server/blob/06e51be17074475e2dcc5e34b5a249253eff3f57/crates/trusted-server-core/src/geo.rs), `GDPR_COUNTRIES`). SharedID Edge also treats Turkey as a GDPR country, which upstream doesn't: stricter, so a Turkish visitor without a TC string gets no EC here.
- **The EID needs TCF Purposes 1 and 4;** the cookie, Purpose 1 ([`consent/mod.rs`](https://github.com/IABTechLab/trusted-server/blob/06e51be17074475e2dcc5e34b5a249253eff3f57/crates/trusted-server-core/src/consent/mod.rs), `gate_eids_by_consent` and `allows_ec_creation`).
- Refusing placeholder passphrases (`PASSPHRASE_PLACEHOLDERS` and `reject_placeholder_secrets` in [`settings.rs`](https://github.com/IABTechLab/trusted-server/blob/06e51be17074475e2dcc5e34b5a249253eff3f57/crates/trusted-server-core/src/settings.rs)); this module adds its own examples to the list.
- The ID format, IPv6 /64 normalization (with Trusted Server's test vectors), the cookie attributes, no refresh, and format-only validation.

Where Trusted Server's draft specification and its code differ, this module follows the code. The code sets `HttpOnly`, and normalizes IPv6 to hex without separators. One deliberate difference in normalization: IPv4-mapped IPv6 addresses are hashed as IPv4 (see [The ID](#the-id)).

## Using it in code

The module and its building blocks are exported for your own builds and for tests. Pass it with the built-in modules, `[...builtInModules, ecModule]`:

```ts
import { createHandler, resolveConfig } from '@sharedid-edge/core';
import { builtInModules } from '@sharedid-edge/modules';
import { ecModule, ecPrefix, normalizeIp, isValidEcId } from '@sharedid-edge/module-ec';
import { parseIp } from '@sharedid-edge/module-ip';

const handler = createHandler({ config: resolveConfig(env), modules: [...builtInModules, ecModule] });

const ip = parseIp('2001:db8:85a3::1');
if (ip) console.log(await ecPrefix(passphrase, normalizeIp(ip)));   // 64 hex characters
```

Other exports:
- `EC_COOKIE`, `EC_MAX_AGE_SECONDS`, `MIN_PASSPHRASE_BYTES`, `EC_PASSPHRASE_PLACEHOLDERS`
- `randomSuffix()`
- `ecDecision(consent, optedOut)` and `ecEidAllowed(consent)` (the consent rules for the cookie and the EID)
- `ecModuleConfig()`, `ecPassphrase()` and `isPlaceholderPassphrase()` (settings parsing)

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `ext.modules.ec` is missing | `ec` isn't in `SID_MODULES`. |
| `ext.modules.ec.status` is `error` | `SID_MODULE_SECRETS` has no `ec.passphrase`, or it's under 32 bytes or a placeholder from documentation (see [Settings](#settings)), or `ec.domain` has a leading dot or isn't a domain. |
| `status` is `empty` and no cookie is set | Consent rules it out (see above). Check the request's `gdpr`, `gdpr_consent`, `Sec-GPC`, `us_privacy`, `gcm_ad_storage` and `coppa`. Or the platform gave no client IP. |
| No EC (and no `_pubcid`) for visitors in the EU, the rest of the EEA, the UK or Turkey | GDPR applies to them, and there's no TC string. Pass the CMP's TC string (`gdpr_consent`, or the `euconsent-v2` cookie). |
| `ts-ec` is set, but the EC isn't in the payload | The TC string consents to Purpose 1 but not Purpose 4, or the request has `gcm_ad_personalization=denied` or `gcm_ad_user_data=denied`. |
| The cookie isn't sent back on later requests | `Domain` doesn't match the page's host. Check `ec.domain`, and that `/_sid/*` is served on your own domain. |
| Two visitors in one office share a prefix | Expected: they share an IP address. The suffix tells them apart. |
