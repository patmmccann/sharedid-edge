# The `reflect` module

Part of the [SharedID Edge specification](../SPEC.md). The general rules for modules, including consent, time limits and [modules on `/sync`](../SPEC.md#modules-on-sync), are there.

Name `reflect`; no `purposes`, no `gvlid`. It runs only when listed in `SID_MODULES`. It re-sets first-party cookies that other scripts on the page wrote, so they become server-set cookies with a new lifetime, as the worker does for the SharedID.

- **Settings,** `SID_MODULE_CONFIG.reflect`: `{ "cookies": [ … ], "keeper": { … } }`. `cookies` has 1 to 10 entries, each:
  - `name` (required): a cookie name (an RFC 6265 token, at most 64 characters). It MUST NOT be `_pubcid`, `_pubcid_sv`, `_pubcid_optout`, `ts-ec` or `euconsent-v2`, nor the worker's configured cookie names, and MUST NOT repeat;
  - `maxAgeDays` (required): an integer from 1 to 400;
  - `domain` (optional): a registrable domain without a leading dot, such as `example.com`, and the cookie gets `Domain=.<domain>`; or `host-only`, and the cookie gets no `Domain` attribute whatever `SID_COOKIE_DOMAIN` says; or `auto`, and it gets the domain Prebid.js reports on the request (`cookie_domain`, checked against the host as for [`SID_COOKIE_DOMAIN=auto`](../SPEC.md#cookie-domain-auto)), else no `Domain`, whatever `SID_COOKIE_DOMAIN` says; a deletion (on opt-out, or when storage isn't allowed) goes to the host and every domain above it. Without it, `SID_COOKIE_DOMAIN` applies;
  - `httpOnly` (optional, default `false`);
  - `deleteOnOptOut` (optional, default `false`);
  - `restore` (optional, default `false`): save the cookie in the keeper cookie and restore it from there (below);
  - `prefer` (optional, default `"browser"`; only with `restore: true`): which value wins when the request carries the cookie and the keeper also has a value for it: `"browser"`, `"backup"` or `"older"` (below);
  - `format` (optional; only with `prefer: "older"`): the value's format, `"ga"`, `"gcl_au"` or `"gcl_aw"`. Without it, the format comes from the name: `_ga` is `"ga"`, `_gcl_au` is `"gcl_au"` and `_gcl_aw` is `"gcl_aw"`. `prefer: "older"` on any other name without `format` is invalid.

  `keeper` (optional; its defaults apply when it's omitted) configures the keeper cookie:
  - `mode` (default `"master"`): `"master"`, one keeper cookie holding every saved value, or `"per-cookie"`, a backup cookie per `restore` cookie (see **Per-cookie backups** below);
  - `cookie` (default `_sid_keep`): a cookie name, with the same rules as `name`, and MUST NOT be one of the configured `cookies`;
  - `suffix` (default `_backup`): 1 to 16 cookie-name characters; a per-cookie backup is named `<name><suffix>`. Each backup name MUST be a valid cookie name and MUST NOT be a configured cookie, the keeper cookie or a reserved name, in either mode;
  - `maxAgeDays` (default `400`): an integer from 1 to 400;
  - `domain` (optional): as for a cookie. Without it, the first `restore` cookie's `domain` applies; without that, `SID_COOKIE_DOMAIN`.

  Any other key, a wrong type or an out-of-range value makes the module an `error` on every call, with no details.
- **Reflection:** for each configured cookie the request carries, in configuration order, the module sets `<name>=<value>; Max-Age=<maxAgeDays × 86400>; Expires=…; Path=/; [Domain=.<domain>;] SameSite=Lax; [Secure;] [HttpOnly]`. The value MUST be the request's value byte for byte: not decoded, re-encoded, trimmed beyond the `Cookie` header's own whitespace, or otherwise changed. When the name repeats in the `Cookie` header (copies set with different `Domain`s), the first is used.
- **Vendor opt-out markers:** for the cookie names below, when any value the request carries for the name is that vendor's opt-out marker, the module MUST NOT set the cookie (neither reflect nor restore it, whatever `prefer` says), MUST drop its saved value, and MUST NOT delete the cookie. A saved value that is a marker is never restored. Percent-decoding means `decodeURIComponent`, applied only when the value starts with `%7B` (case-insensitive); a value over 4096 characters, or one that doesn't decode or parse as a JSON object, isn't a marker. The markers:
  - `id5id`: `0`; or a JSON object (percent-decoded or not) whose `universal_uid` is the string `"0"` or whose `privacy.id5_consent` is `false`, at the top level or in any value of its `pbjs` object;
  - `__uid_2`: a JSON object (percent-decoded or not) whose `status` is `"optout"`.
- A cookie is **not reflected** when its value is empty, longer than 1024 characters, quoted, or contains a character that isn't a cookie-octet (RFC 6265). The other cookies are still reflected.
- **The keeper cookie** holds the last known value of each `restore` cookie. Its value is the base64url encoding (RFC 4648 section 5, without padding) of a JSON object mapping cookie names to values, with keys in configuration order. It's set `HttpOnly`, with the keeper's `maxAgeDays` and `Domain`, and with `Path=/`, `SameSite=Lax` and `Secure` (over https) like the others. Its name and value together MUST NOT exceed 4096 bytes: entries are added in configuration order, and one that would take it over is left out (that cookie is still reflected) while later ones are still tried.
- **Reading the keeper:** its value is read byte for byte, like the other cookies. A value that isn't base64url without padding, isn't a JSON object, or is over 4096 characters counts as empty, and so does each entry whose value isn't a string that could be reflected. It's never an error.
- **Restoring,** on each `/v1` or `/sync` request where storage is allowed, for each `restore` cookie in configuration order:
  - the request carries it, the keeper has a value for it, and the **backup wins** (below): it's **restored** over the request's value, set with the saved value and its own configured attributes as if reflected, and the saved value stays saved;
  - the request carries it with a value that can be reflected: it's reflected, and that value is saved;
  - the request doesn't carry it, and the keeper has a value for it: it's **restored**, set with that value and its own configured attributes as if reflected, and the value stays saved;
  - the request carries it with a value that can't be reflected: it's left alone, and its saved value is dropped;
  - otherwise nothing is saved for it.

  Whether the backup wins over a value the request carries depends on `prefer`:
  - `"browser"`: never. The request's value is current (the behaviour above).
  - `"backup"`: always, whatever the request's value is, including one that can't be reflected.
  - `"older"`: when both values parse in the cookie's `format` and the saved value's creation time is strictly earlier than the request's. On equal times, or when either value doesn't parse, the request's value wins, as with `"browser"`. A value parses when it matches its format exactly, with the creation time `<t>` as exactly 10 decimal digits (Unix seconds) no later than 86400 seconds after the worker's current time:
    - `"ga"`: `GA1.<d>.<n>.<t>`, where `<d>` is 1 or 2 digits not starting with `0` and `<n>` is 1 to 20 digits (the Google Analytics `_ga` cookie, `GA1.1.…` or `GA1.2.…`);
    - `"gcl_au"`: `1.<d>.<n>.<t>`, with `<d>` and `<n>` as for `"ga"` (the Google conversion linker's `_gcl_au`);
    - `"gcl_aw"`: `GCL.<t>.<c>`, where `<c>` is one or more of `A`–`Z`, `a`–`z`, `0`–`9`, `_` and `-` (the Google Ads click cookie `_gcl_aw`; `<t>` is the click's time).

  Values are compared and copied, never changed: a restored value is the saved value byte for byte.

  When the request carries the [revocation marker](../SPEC.md#the-id) (storage `{ allowed: true, revoked: true }`), the keeper and the per-cookie backups count as empty: nothing saved before the withdrawal is restored or kept, whatever `prefer` says. The keeper and the backups the request carries MUST first be deleted on every domain they could be on (with a `domain` of `auto`, or none under `SID_COOKIE_DOMAIN=auto`, the host and each domain above it, as for any deletion on `auto`; on a fixed domain, that domain and host-only, the host-only deletion added by core), since a copy on another domain than the one rewritten would outlive the marker. The cookies the request carries are then reflected and saved as above, so the keeper (or each backup) is rewritten with those values, or stays deleted.

  The keeper is then set with the saved values on every such request, which refreshes its expiry. When nothing is left to save and the request carried a keeper, it's deleted. With no `restore` cookie configured, no keeper is set, and one the request carries is deleted.
- **Output:** cookies only, so the status is `empty`. Nothing is added to `eids` or `ortb2`, and neither names nor values are reported.
- **Consent:** the module reflects only when `storage.allowed` is true: not on opt-out, `Sec-GPC: 1`, `coppa=1`, a `us_privacy` opt-out of sale, a TC string that doesn't give the SharedID's consent, or GDPR applying without a TC string. It then reflects and restores nothing, and deletes none of the configured cookies, which belong to other scripts. It deletes the keeper cookie, this worker's own store of identifiers, when the request carries it.
- **Opt-out:** `{basePath}/optout` deletes a configured cookie the browser sent only when its `deleteOnOptOut` is `true`, with the configured `Domain` and `HttpOnly`. It always deletes the keeper cookie the browser sent, whatever `deleteOnOptOut` says, and also when `reflect` isn't in `SID_MODULES` or no cookie has `restore` (then at the configured or default name).
- **Per-cookie backups** (`keeper.mode: "per-cookie"`): each `restore` cookie's saved value is held in its own backup cookie instead of the keeper cookie, so each has its own size limit and they're independent. The rules above apply with the backup in place of the keeper's entry:
  - **Reading:** a backup's value is read byte for byte and used only when it's reflectable (as for a reflected cookie).
  - **Writing:** `<name><suffix>=<value>; Max-Age=<keeper.maxAgeDays × 86400>; Expires=…; Path=/; [Domain=.<domain>;] SameSite=Lax; [Secure;] HttpOnly`, with the saved value byte for byte, on every request where the value is saved, after the reflected cookies. `Domain` is `keeper.domain`, else the cookie's own `domain`, else `SID_COOKIE_DOMAIN`. A backup the request carried with no value left to save is deleted.
  - **Migration:** values are read from both forms. The configured form wins where both have a value, and the other fills gaps; the other form's cookies the request carried are then deleted. So changing `mode` loses no saved value.
  - **Consent and opt-out:** as for the keeper. When storage isn't allowed, every backup the request carries is deleted, and `{basePath}/optout` deletes the keeper cookie and every backup, in either mode. That includes the backup of a configured cookie whose `restore` was turned off, when its backup name is a valid cookie name no other cookie uses.
  - **Switching to `master`:** a per-cookie backup is deleted once its value is in the keeper. One whose value didn't fit in the keeper's 4096 bytes is kept and refreshed.
- **Duplicates:** when the request carries a configured cookie more than once, every copy has the **same** value, and the copy being set has a `Domain` (its own `domain`, else `SID_COOKIE_DOMAIN`), the module MUST also delete the host-only copy: an empty value, `Max-Age=0`, no `Domain`, and the cookie's `HttpOnly`. That leaves the domain copy, so the browser keeps one. When the copies' values differ, it deletes neither: another copy may be its owner's newer write (a rotated ID, or its opt-out). The keeper, the worker's own cookie, gets its host-only copy deleted whenever it's duplicated and set on a domain.
- **Attributes:** the worker can't see a cookie's original attributes. If they differ (for example the original is host-only and `domain` is set), the browser keeps two cookies of that name. Configuration SHOULD match the original's `Domain` and `HttpOnly`.
- Its `routes` are `v1` and `sync`: Prebid.js's `/sync` call on page views reflects, saves and restores cookies without the page calling `/v1`, as often as the sync response's browser cache allows (see [Modules on `/sync`](../SPEC.md#modules-on-sync)).
