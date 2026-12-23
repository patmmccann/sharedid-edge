# The `gcm` module

Part of the [SharedID Edge specification](../SPEC.md). The general rules for modules, for [consent providers](../SPEC.md#consent-providers) and for [consent restrictions](../SPEC.md#consent-restrictions), are there.

Name `gcm`; no `purposes`, no `gvlid`, no settings. It reads Google Consent Mode v2 from the request: its `consent` hook gives the SharedID's storage decision a denial for `ad_storage`, and its `restrict` hook restricts core and the other modules for `ad_user_data` and `ad_personalization`. It adds nothing to the payload. It is **opt-in at build time**: not among the built-in modules, so a deployment adds it to its build and then lists it in `SID_MODULES`. Without it, the `gcm_*` parameters are ignored. Its `run`, on `/v1` only, does nothing and reports `empty`.

## Inputs

One query parameter per signal, as Prebid.js's SharedID module sends them to `pixelUrl` with `pixelConsent: true` and its `consentManagementGcm` module: `gcm_ad_storage`, `gcm_analytics_storage`, `gcm_ad_user_data` and `gcm_ad_personalization`, each `granted` or `denied`. A page that calls `/v1` or `/sync` itself can add them the same way.

- A signal is **denied** when a parameter for it has the value `denied`, after trimming white space. A signal sent more than once is denied if any copy says so.
- Anything else denies nothing: `granted`, another value (`DENIED`, `0`), an empty value or no parameter.
- Nothing else is read: not Google's own `gcs` and `gcd` tag parameters, and not the page's `dataLayer`, which the worker never sees.

## What a denial does

Only a denial changes anything, wherever the visitor is and whatever a TC string, a GPP string or another consent module says. The mapping follows Prebid.js's `gcmControl` defaults (`ad_storage` to `accessDevice`; `ad_user_data` to `transmitEids`, `transmitUfpd` and `transmitPreciseGeo`; `ad_personalization` to `enrichEids`) and Google's mapping of TCF purposes to Consent Mode (Purpose 1 to `ad_storage`, Purpose 7 to `ad_user_data`, Purposes 3 and 4 to `ad_personalization`).

| Denied | Hook | Gives | Reason |
| --- | --- | --- | --- |
| `ad_storage` | `consent` | A consent provider's denial: storage is denied and the ID cookies are deleted, as with GPC | `gcm: ad_storage denied` |
| `ad_storage` | `restrict` | `purposes` 1 | `gcm: ad_storage denied` |
| `ad_user_data` | `restrict` | `userData`, `vendors`, `purposes` 7 | `gcm: ad_user_data denied` |
| `ad_personalization` | `restrict` | `vendors`, `purposes` 3 and 4 | `gcm: ad_personalization denied` |
| `analytics_storage` | | Nothing | |

With both `ad_user_data` and `ad_personalization` denied, `vendors` has `ad_user_data`'s reason.

So, through core's rules ([consent providers](../SPEC.md#consent-providers), [consent restrictions](../SPEC.md#consent-restrictions)):

- **`ad_storage` denied:** no SharedID, existing ID cookies deleted (after the opt-out cookie, GPC, COPPA and a `us_privacy` opt-out of sale, which stay the reason first). No other consent provider's grant lifts it. Modules that follow the storage decision ([`reflect`](reflect.md), [`clickid`](clickid.md), [`encrypted-ip`](encrypted-ip.md), vendor modules' caches) store nothing; [`ec`](ec.md) withdraws its cookie; modules declaring Purpose 1 ([`tag-gateway`](tag-gateway.md), [`id5`](id5.md), [`intentiq`](intentiq.md)) don't run, and forwarding and module requests are blocked.
- **`ad_user_data` denied:** no precise location ([`ip`](ip.md), [`geo`](geo.md)'s precise fields, [`encrypted-ip`](encrypted-ip.md), the client IP and location `tag-gateway` would forward), no high-entropy device data from [`ua`](ua.md), nothing forwarded and no module requests, even anonymously under GPC; vendor modules (`gvlid`) and modules declaring Purpose 7 don't run, and vendor modules' opt-out cookies are deleted; [`vendor-ids`](vendor-ids.md) returns no EIDs; `clickid` stores nothing and deletes click IDs; `ec` returns no EID.
- **`ad_personalization` denied:** vendor modules and modules declaring Purposes 3 or 4 don't run, and vendor modules' opt-out cookies are deleted; [`vendor-ids`](vendor-ids.md) returns no EIDs; `ec` returns no EID.

The SharedID follows `ad_storage` alone, as Prebid.js's `accessDevice` does: a visitor who denies `ad_personalization` and grants `ad_storage` keeps it.

**Never a grant.** The module never returns a grant and never lifts a restriction: where GDPR applies and there's no TC string, a visitor with every signal granted still gets no SharedID, and a TC string, GPC, COPPA, a `us_privacy` opt-out of sale or the opt-out cookie that denies still denies.

**Reasons in more than one denial.** Each restriction gives the reason of the signal behind it. When a module is ruled out twice, the first rule in core's order gives the reason: the storage denial before `userData` in the forwarding decision, and `vendors` before a module's purposes, in their declared order, for running a module.

## Conformance

`conformance/cases/module-gcm.json` (the storage decision), `module-gcm-ip.json`, `module-gcm-ua.json`, `module-gcm-ec.json`, `module-gcm-tag-gateway.json` and `module-gcm-vendors.json` (`id5` and `intentiq`), built `vendor-modules`; and in `consent.json`, the default build, the `gcm_*` parameters ignored without the module.
