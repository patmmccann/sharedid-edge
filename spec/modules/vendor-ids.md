# The `vendor-ids` module

Part of the [SharedID Edge specification](../SPEC.md). The general rules for modules, including consent and time limits, are there.

Name `vendor-ids`; no `gvlid` and no declared `purposes`: it checks each vendor's TCF consent itself (below). It is **opt-in at build time**: not among the built-in modules, so a deployment adds it to its build and then lists it in `SID_MODULES`. It returns IDs that ad tech vendors already keep in the visitor's first-party cookies, as OpenRTB EIDs, for callers of `{basePath}/v1` that don't run Prebid.js's User ID modules. It reads only the request's cookies and consent signals: it makes no network calls, sets and deletes no cookies, and runs only on `/v1`.

## Settings

`SID_MODULE_CONFIG["vendor-ids"]` is an object keyed by vendor, with at least one vendor. A vendor not listed is off. Each value is `{}`, for the vendor's default cookies, or `{ "cookies": [...] }`: 1 to 5 distinct cookie names (RFC 6265 tokens, at most 64 characters), read in order. Any other key or value makes the module an `error` on every call, with no details.

| Vendor | Default cookies | EID `source` | `atype` | UID `ext` | TCF vendor ID |
| --- | --- | --- | --- | --- | --- |
| `criteo` | `cto_bidid` | `criteo.com` | 1 | none | 91 |
| `unifiedid` | `pbjs-unifiedid` | `adserver.org` | 1 | `{ "rtiPartner": "TDID" }` | 21 |
| `id5` | `id5id` | `id5-sync.com` | 1 | `{ "linkType": n }` when the cookie has one | 131 |
| `uid2` | `__uid2_advertising_token`, `__uid_2` | `uidapi.com` | 3 | none | none |

The `source`, `atype` and `ext` are those Prebid.js's User ID modules (`criteoIdSystem`, `unifiedIdSystem`, `id5IdSystem`, `uid2IdSystem`) give the same IDs.

## Reading a cookie

A cookie's value is URL-decoded once, as Prebid.js writes it; a value that isn't valid percent-encoding has no ID. A cookie holds an ID, the vendor's **opt-out**, or nothing. Every ID MUST match `^[A-Za-z0-9._~+/=*-]{1,1024}$` and MUST NOT be `0` (the Unified ID: a UUID). A value of `0` is an opt-out for every vendor.

- **`criteo`:** the value, or `criteoId` when the value is a JSON object; `0` in either is an opt-out.
- **`unifiedid`:** `TDID` in a JSON object, or the value itself; a UUID. `00000000-0000-0000-0000-000000000000` (The Trade Desk's opt-out) and `0` are opt-outs.
- **`id5`:** a JSON object holding ID5 answers: the object itself, then each object in its `pbjs` object, which keys answers by ID5 partner number (`{"pbjs":{"173":{"universal_uid":"ID5*…"}}}`). In each answer, the ID is the first UID of `ids.id5id.eid` (ID5's current format), else `universal_uid`, as Prebid.js's `id5IdSystem` decodes it; the parsing is `id5Eids`, shared with the `id5` vendor module. The cookie's ID is the first answer's with one. An opt-out when, in any answer, `universal_uid` is `"0"`, the first `ids.id5id` UID is `"0"`, or `privacy.id5_consent` is `false` (ID5's opt-out), or when `ab_testing.result` is `"control"` (Prebid.js doesn't expose the ID to the control group). `ext.linkType` is kept when it is an integer from 0 to 99.
- **`uid2`:** a JSON object: with `latestToken` (Prebid.js's `uid2IdSystem`), that identity; otherwise `identity` when it's an object, else the object itself (the UID2 SDK). The ID is the identity's `advertising_token` while `identity_expires` (milliseconds since the epoch) is in the future. An opt-out when the value is `optout`, the object's `status` is `"optout"`, `identity` or `latestToken` is `"optout"`, or the identity's `status` or `advertising_token` is `"optout"`. No ID when the token has expired or has no expiry, or the value isn't a JSON object.

Every copy of a cookie is read: the `Cookie` header can carry several values for one name (a host-only copy and a domain copy, say), in the order the browser sends them. For each vendor, in the table's order: when any copy of any of its cookies holds an opt-out, the vendor is left out, whatever its other cookies hold; otherwise the first of its cookies with an ID gives one EID `{ "source", "uids": [{ "id", "atype", "ext"? }] }`. The EIDs follow the SharedID's in `eids`. With none, the module reports `empty`.

## Consent

No vendor ID is returned when any of these holds:

- `storage.allowed` is false (opt-out, `Sec-GPC: 1`, `coppa=1`, a consent provider's denial, or a TC string that doesn't allow the SharedID);
- the US Privacy string, from the `us_privacy` parameter, else the `usprivacy` cookie, has `Y` (in either case) as its third character;
- the `gpp` module's signal for the request's `gpp` and `gpp_sid` denies (see [the `gpp` module](gpp.md)), whether or not `gpp` is in `SID_MODULES`;
- a [consent restriction](../SPEC.md#consent-restrictions) restricts `vendors` or Purpose 1 (every ID it returns is a vendor's, and each needs Purpose 1), with the [`gcm`](gcm.md) module when `ad_user_data` or `ad_personalization` is denied; a `userData` restriction alone, or one of other purposes, leaves them;
- GDPR applies and there is no TC string.

With a TC string, wherever the visitor is, a vendor's ID is returned only when the TC string can be read and its core segment gives that vendor consent, consent for Purpose 1, and consent or legitimate interest for at least one of Purposes 2 to 10. A vendor without a TCF vendor ID (`uid2`) is never returned with a TC string.
