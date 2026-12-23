# packages/modules/vendor-ids

User documentation is in [README.md](README.md) (also the npm package page); keep it in step with behaviour changes. The rules for every module are in [`../AGENTS.md`](../AGENTS.md), including [opt-in modules](../AGENTS.md#opt-in-modules).

The `vendor-ids` module (`@sharedid-edge/module-vendor-ids`): IDs vendors already keep in first-party cookies, as EIDs in `/v1`. See the [spec](../../../spec/modules/vendor-ids.md).

- **Opt-in.** `"optIn": true`; not in `builtInModules`, and not in the Cloudflare Snippet's `MODULES`.
- **Cookies only, read only.** No network calls, no cookies set or deleted, no ID created or derived. A vendor not named in the settings is never read.
- **Match Prebid.js.** Each vendor's `source`, `atype` and UID `ext` follow its Prebid.js User ID module's EID config, and its cookie formats what that module (or the vendor's SDK) writes. A new vendor needs its Prebid.js EID config, its cookie format, its opt-out marker, its TCF vendor ID, and a row in the spec, README and conformance case.
- **When in doubt, omit.** A value that isn't the vendor's format or an expired token gives no ID; an opt-out marker in any of a vendor's cookies, or in any copy of one the header repeats (`cookieValues`), leaves the vendor out (`OPT_OUT`), so no other cookie revives it. A vendor whose opt-out the worker can't see (Yahoo ConnectID keeps it in `localStorage`) gives no ID. Never turn an opt-out marker into an ID, and never let one vendor's TCF consent cover another's.
- **Consent:** `requestDenial` (the storage decision, `us_privacy`, the `gpp` module's signal, a `vendors` or Purpose 1 restriction) for every vendor, then `vendorDenial` per vendor (its own TCF vendor consent, Purpose 1 and a use purpose, for any TC string; a vendor without a TCF vendor ID never with one).
- **Tests:** `test/vendor-ids.test.ts` (each vendor's format and EID, opt-out markers, settings, and every consent case through core's handler). Conformance: `conformance/cases/module-vendor-ids.json` (the opt-in build).
