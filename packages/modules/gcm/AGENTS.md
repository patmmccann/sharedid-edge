# packages/modules/gcm

User documentation is in [README.md](README.md) (also the npm package page); keep it in step with behaviour changes. The rules for every module are in [`../AGENTS.md`](../AGENTS.md), including [consent providers](../AGENTS.md#consent-providers) and [opt-in modules](../AGENTS.md#opt-in-modules).

The `gcm` module (`@sharedid-edge/module-gcm`): Google Consent Mode v2 denials from the request's `gcm_*` parameters, as Prebid.js's `pixelConsent` sends them. See the [spec](../../../spec/modules/gcm.md).

- **Opt-in.** `"optIn": true`; never add it to `builtInModules`: the default builds leave consent modules out (`NO_CONSENT_HOOKS`, `NO_CONSENT_RESTRICTIONS`), so it would be ignored there. It's in the Cloudflare Snippet's `MODULES`, which bundles only what `SID_MODULES` lists. No settings, so no parser.
- **Two hooks.** `consent` gives the storage decision `ad_storage`'s denial (a consent provider's denial, which no other provider's grant lifts); `restrict` gives core's generic restrictions (`userData`, `vendors`, `purposes`) for the other signals. Keep the Consent Mode mapping here, in `gcmRestrictions`: core has no Consent Mode names, and checks only the restrictions.
- **Denies, never grants.** Only `denied` counts. Don't add a grant, or let `granted` lift anything: Consent Mode grants come from the page and aren't consent where GDPR needs a TC string.
- **The mapping follows Prebid.js's `gcmControl` defaults and Google's TCF mapping** (Purpose 1 `ad_storage`, 7 `ad_user_data`, 3 and 4 `ad_personalization`). A change to it changes what other modules do: update the README's table, the spec, and the conformance cases.
- **Small, and nothing kept:** read the four parameters, nothing else (not `gcs`, `gcd`); reasons hold only signal names.
- **Tests:** `test/gcm.test.ts` (parsing, the mapping, and the module through core's handler: storage over a TC string and another provider's grant, never over GPC, COPPA, opt-out or GDPR; vendor and purpose skips; precise location). Conformance: `conformance/cases/module-gcm*.json` (the opt-in build), and in `consent.json` the parameters ignored without the module.
