# packages/modules

The modules this project maintains, listed in the [module index](../../docs/modules.md#module-index), each its own package (`@sharedid-edge/module-<name>`), plus [`all`](all/README.md) (`@sharedid-edge/modules`), the built-in list. Vendor modules live in [`../vendor-modules/`](../vendor-modules/AGENTS.md), with extra rules. Each module's own `AGENTS.md` adds its specifics.

- **Project modules are built in,** unless they're [opt-in](#opt-in-modules). Every adapter bundles them through `builtInModules` (`all/src/index.ts`); a new module is added there, never to an adapter. Being built in doesn't turn a module on: it does nothing until listed in `SID_MODULES`.
- **A package per module,** depending only on `@sharedid-edge/core`'s public API (and, where it saves duplicating code, another project module's exports, as the `ec` vendor module uses `ip`'s parser). Core never depends on a module.
- **Platform-neutral**, like core: `lib: ["ES2023", "WebWorker"]`, no Node or DOM types, no runtime dependencies besides core (the exception is `ua`, which bundles `isbot`, and `bowser` in opt-in builds; see its `AGENTS.md`). Platform data comes through `PlatformInfo`, never `request.cf` or headers read directly; add new fields to `PlatformInfo` in core and to the adapters.
- **No network calls,** and no data updates during requests. The exceptions go through core, never `fetch` itself: a [forwarding module](#forwarding-modules), which passes requests on to the hosts it declares with core's `forward`, and a vendor module with [`fetching`](#module-requests), which sends requests from `run` with `context.fetch`.
- **Scheduled reference data** uses the opt-in [updater](../data-updates/README.md). Adapter setup/background work loads validated snapshots from private storage; a module's `run` reads only the in-memory copy. Downloads and conversion run on the scheduler or administrative command. `stale: true` reports missing or old data while usable last-good output may still contribute; an expiry may drop it. Never give an updater request context or cache visitor data with the reference data.
- **Nothing from a request outlives it.** A module object, and anything at a module's top level, can serve many visitors in turn: adapters keep a handler for as long as the settings don't change, and the Fastly adapter's reusable-sandbox build keeps the whole JavaScript instance from one request to the next. So keep no request data (IP, cookies, consent, IDs, headers, location, User-Agent) in module-level variables, closures made at setup, or caches; derive everything from the context on each run. Caches of constants or of configuration are fine. Don't write to `config` or `secrets` (they're frozen: the write throws and the module reports `error`), and don't use a module-level regular expression with the `g` or `y` flag, whose `lastIndex` carries over between calls.

## Writing a module

```ts
export const example = defineModule({
  name: 'example',          // lowercase, digits and -
  purposes: [1, 7],         // TCF purposes it needs publisher consent for when GDPR applies; omit if none
  routes: ['v1'],           // where it runs: 'v1' (the default) and/or 'sync'; see below
  run(context) {            // may be async; must not make network calls
    return { ortb2: { device: { ext: { example: 1 } } } };   // or { eids: [...] }, or undefined
  }
});
```

- Output is OpenRTB: `eids` in the `user.ext.eids` shape, other signals as an `ortb2` fragment. It's deep-merged with other modules' output in `SID_MODULES` order. The one exception is `eip`, the client IP encrypted per recipient ([`encrypted-ip`](encrypted-ip/AGENTS.md)): each value is for one recipient, and pages hand `ortb2` to every bidder, so it's a payload field of its own, which core checks.
- **`routes`** says where the module runs: `['v1']` (the default) or `['v1', 'sync']`. Add `'sync'` only for modules that maintain cookies (`reflect`, and the `ec` vendor module) or report traffic (`bot`, and `ua` for its bot check alone): Prebid.js calls `/sync` (its `pixelUrl`) on page views, so they run with no page code. On `/sync` the module gets the same context (`route` is `sync`, so a module that also returns data, like `ua`, can skip that work), but only its `cookies` and `traffic` report are used (the report for `SID_SKIP_BOTS` only); `eids` and `ortb2` are dropped, since the response is a GIF. Modules that return data (`ip`, `geo`) stay on `v1`. Deployers can narrow it with `SID_SYNC_MODULES`. The browser caches a successful sync for `SID_SYNC_CACHE_SECONDS` (a day by default), so don't rely on running there on every page view. A module that must see every sync (`clickid`, which reads the landing page from the `Referer`) returns `noStore: true`, which makes that sync `no-store`; it costs a request per page view, so don't use it for modules that are fine running once a day.
- Use `context.config` for settings (from `SID_MODULE_CONFIG`), and validate them: it's `Record<string, unknown>`, frozen all the way down (copy before changing anything). Settings that could leak data on a typo throw, so the module reports `error` instead.
- **Parse settings with an exported function, usable when a Snippet is built.** The Cloudflare Snippet validates settings when it's built and ships them parsed ([PREVALIDATED](../adapters/cloudflare/AGENTS.md)): a module whose settings take more than a line to check exports a pure parser (`reflectModuleConfig`, `clickIdModuleConfig`, `botSettings`, `uaSettings`: the raw entry in, the parsed settings out, a `TypeError` with a message naming the setting on anything invalid), reads its settings only through it, starts it with `if ((globalThis as { __SID_PREVALIDATED__?: boolean }).__SID_PREVALIDATED__ === true) return config as unknown as Settings;` (the Snippet passes the parsed settings as the entry, and its build-time `define` turns the rest of the parser into dead code), and lists the parser in `MODULES` in `packages/adapters/cloudflare/scripts/build-snippet.mjs`. The parser mustn't depend on the request, the clock or anything else known only at run time. Gate a new optional feature behind a setting the parser resolves, so a Snippet whose settings don't use it can leave its code out (an `__SID_UNUSED_*` flag; see the [Cloudflare adapter's `AGENTS.md`](../adapters/cloudflare/AGENTS.md)), and add a configuration that uses it, and one that doesn't, to `scripts/test-snippet.mjs` there.
- Secrets come from `SID_MODULE_SECRETS` (`context.secrets`). Never return, log or put them in an error message.
- Data that locates the user precisely (a full IP address, coordinates, a postal code, a city) is sent in full or not at all, and left out when `preciseLocationDenial(consent)` gives a reason.
- `context.cookieDomain` is `SID_COOKIE_DOMAIN`, the `Domain` core gives your cookies when you don't set one, or `undefined` for host-only (with `SID_COOKIE_DOMAIN=auto`, this request's resolved domain). A cookie's `hostOnly: true` overrides it.
- **A `domain` setting takes `auto` too** (`reflect`, `clickid`, `ec` do): pass it through as the cookie's `domain: 'auto'`, and core sets it on the domain Prebid.js reported (`cookie_domain`, checked against the host), else host-only, and deletes it everywhere it could be when you delete it (`maxAgeSeconds: 0`), on opt-out or otherwise. `context.autoCookieDomain` is that domain (undefined for host-only), for a module that needs it, as `reflect` does to tidy duplicates. See [Cookie domain `auto`](../../spec/SPEC.md#cookie-domain-auto).
- `context.storage` is the worker's own storage decision for the SharedID (`{ allowed: false, reason }` on opt-out, GPC, COPPA, a US Privacy opt-out of sale or denied consent). A module that stores or extends an identifier should follow it, as `reflect` does.
- **Saved copies of identifiers** that the module may restore or return later (the `reflect` module's keeper, the `id5` and `intentiq` caches) follow the revocation marker: with `storage.revoked`, restore or return nothing saved before it, delete the copies the browser sent ahead of any rewrite (on `auto`, core deletes them everywhere they could be; on a fixed domain, core adds a host-only deletion for each `revokedCookies` name, so don't add one in the module), and declare those cookies in `revokedCookies`, so core deletes them on a request with the marker that the module doesn't run on or fails ([The ID](../../spec/SPEC.md#the-id)).
- Don't put personal data in the output unless the publisher enabled it in the module's config, and default to off. Never log, store or hash request data, or put it anywhere but the response to the same request.
- A module that throws or exceeds `SID_MODULE_TIMEOUT_MS` is reported (`ext.modules`) and left out. Don't rely on that for control flow; return `undefined` when there's nothing to add.
- A module with a `gvlid` acts for that TCF vendor: where GDPR applies, core runs it only with a readable TC string whose core segment has the vendor's consent and consent for each of its `purposes` (the publisher segment doesn't count), and when it skips the module it deletes the cookies the module declares in `optOutCookies` (those the browser sent). A module without a `gvlid` acts for the publisher: its `purposes` are checked in the publisher segment.

## Consent providers

A module can read a consent signal core doesn't (a CMP's cookie, a GPP string, Google Consent Mode's `gcm_*` parameters; TCF stays in core, and builds that never need it leave its decoder out with `--no-tcf`) with a `consent(context)` hook; spec: [Consent providers](../../spec/SPEC.md#consent-providers).

```ts
consent({ cookies, config }) {   // synchronous; the request, URL, cookies, platform, core's consent signals, config
  return { consent: 'denied', reason: 'example: refused' };   // or { consent: 'granted' }, or undefined (unknown)
}
```

- **Unknown on doubt.** Return `undefined` for a missing, malformed or pre-choice signal, never `granted`. Parse defensively and don't throw on request data: a hook that throws denies storage (`<name>: error`), for every request, which is right for invalid settings (fail closed) and wrong for one odd cookie.
- **What a signal can do:** a denial denies the SharedID everywhere (GDPR or not, TC string or not) and deletes it; a grant only allows it where GDPR applies and there's no TC string. GPC, COPPA, a US Privacy opt-out of sale and the opt-out cookie come first. Don't try to get round that in the module.
- **Runs whenever it's in `SID_MODULES`,** on `/v1` and `/sync`, whatever its `routes`; `run` still runs only on its routes. Keep the hook cheap: it runs on every request.
- **Restrictions beyond the SharedID:** a `restrict(context)` hook returns `{ userData?, vendors?, purposes? }` (each a reason; `purposes` by TCF purpose number), which core applies to precise location, forwarding and module runs (spec: [Consent restrictions](../../spec/SPEC.md#consent-restrictions)); `gcm` is the model. It runs on opt-out too, and only restricts. A module that applies TCF purposes to its own data itself (`clickid`, `ec`) also follows `consent.restricted` for those purposes.
- **Opt-in builds.** No built-in module has a hook (a test in `all/` checks): the default builds define `globalThis.__SID_NO_CONSENT_HOOKS__` so core's provider code compiles away ([`NO_CONSENT_HOOKS`](../core/src/modules.ts)). A module with a hook is therefore an [opt-in module](#opt-in-modules), added with `--module`; adding one to `builtInModules` would be silently ignored by those builds.

## Opt-in modules

A project module that most deployments don't need, or that would make every build bigger, is opt-in: `"optIn": true` and `"export"` in its `sharedidEdge` block, and not in `builtInModules`. Deployers add it as `<package>#<export>` like a vendor module (see [Opt-in project modules](../../docs/development.md#opt-in-project-modules)). `node scripts/docs.mjs` checks the built-in list against the flag. Its conformance cases use `"build": ["vendor-modules"]`, the opt-in build, which adds the opt-in project modules too. List it in the Snippet build's `MODULES` if it fits there: a Snippet bundles only the modules `SID_MODULES` names. [`cmp`](cmp/README.md), [`gpp`](gpp/README.md), [`gcm`](gcm/README.md) and [`encrypted-ip`](encrypted-ip/README.md) are four.

## Forwarding modules

A module can own paths on the site, outside the base path, and answer them by forwarding requests to a service it names: [`tag-gateway`](tag-gateway/README.md) serves Google's tag gateway from `/metrics` this way. Spec: [Forwarding modules](../../spec/SPEC.md#forwarding-modules).

```ts
forwarding: {
  hosts: ['*.example-service.com'],             // declared in code, and as "forwards" in its sharedidEdge block
  paths: config => settings(config).paths,      // the prefixes it owns, from its settings; throw on invalid ones
  anonymousOnGpc: config => settings(config).gpc === 'forward-anonymous',   // optional; default: GPC blocks
  async serve({ decision, forward, request, url, platform, consent, cookies, body }) {
    if (!decision.forward) return new Response(null, { status: 204 });      // answer without sending anything
    return forward(`https://a.example-service.com${url.pathname}`, { method: request.method, headers });
  }
}
```

The rules, from the maintainer's decision on forwarding (#28, 2026-11-10), which every forwarding module, project or vendor, follows:

- **Off by default, with an explicit host list.** A forwarding module is an [opt-in module](#opt-in-modules) (`"optIn": true`; vendor modules always are): it isn't in `builtInModules`, owns no path until it's in `SID_MODULES` and configured, and reaches only `forwarding.hosts`, which core enforces on every request (`forward` refuses any other host, `http`, other ports and credentials, and doesn't follow redirects). Never an open proxy: no setting may name the host, and the URL is built from the configuration, never from the request's `Host` or forwarding headers. The default builds define `__SID_NO_FORWARDING__`, so a forwarding module added to `builtInModules` would be ignored there.
- **Disclosed prominently.** The README starts, before its first section, with a box (a blockquote beginning `> **⚠ This module forwards data to`, naming every host in backticks) stating **what** is sent, to **which host**, **when**, and under **which consent conditions**. List the hosts as `forwards` in the `sharedidEdge` block: the generated module index marks the row "⚠ forwards data to `<host>`". `npm run check:docs` fails without the box, or when a host in `forwards` isn't in the box or the module's code.
- **Report, without values.** Core adds `forwards` (whether this visitor's requests are forwarded) to the module's `ext.modules` report on `/v1`, and `X-SharedID-Forwarding` to its responses. Never put request data in either, or anywhere else.
- **Co-located where possible.** Prefer a service on the same platform and network as the worker (a Cloudflare service binding, a container on the same host or VPC, server-side GTM behind the same load balancer). Forwarding to a distant third party over the public internet is the exception, and the README justifies it (`tag-gateway`: Google's gateway exists only there, and Cloudflare's built-in integration is the preferred option on Cloudflare).
- **Still subject to the privacy lines.** Core decides before the module runs: nothing is sent on opt-out, COPPA, a consent provider's denial, an unreadable TC string, or where GDPR applies without a TC string or without the module's `purposes` in its publisher segment; with GPC, nothing unless `anonymousOnGpc` says so, and then core strips every client address header. Pick `purposes` for what the service does with the data, and document them. Send the full IP and precise location only when `preciseLocationDenial(consent)` allows, from `PlatformInfo`, in full or not at all. Never copy the request's own `X-Forwarded-*`, client IP or CDN location headers: pass on an allow-list of request headers and cookies, not everything but a deny-list.
- **Harmless when blocked.** A blocked request still gets the module's answer, which mustn't break the page (an empty script, a `204`) and carries nothing from the other service.
- **Bounded.** Core reads a `POST` body (at most 64 KiB) only when the decision forwards, and gives it as `body`; never read `request.body` yourself. `forward` gives up after 10 seconds; a failure is a `502`. Don't cache visitor requests or responses; set `Cache-Control` to what the service's documentation allows.
- **Platforms.** Adapters that can send requests pass `forwardFetch` (core's `fetchForward`); the others refuse a forwarding module in `SID_MODULES` (a 500, not ignored). Say in the README which platforms work, and why the others don't.
- **Tests never reach the service:** unit tests pass a stub as `forwardFetch`; conformance cases run against the local stand-in in `conformance/src/upstream-stand-in.ts` (add the service's hosts there).

## Module requests

A vendor module that looks an ID up from the vendor's API (`id5`) declares `fetching: { hosts: [...] }` and gets `context.fetch` in `run` (spec: [Module requests](../../spec/SPEC.md#module-requests)). The forwarding rules above apply (opt-in, declared hosts, the disclosure box, `network` and `forwards` in its metadata, platforms), plus:

- **`context.fetch` is absent when blocked** (opt-out, COPPA, GPC, a consent provider's denial, TCF, the module's own consent rule): check it, and send nothing without it. Add your own denials on top, and delete your cache on any of them.
- **Bounded:** pass `timeoutMs`; core never waits longer than four fifths of `SID_MODULE_TIMEOUT_MS`, so answer from a cache when the request times out. Tell deployers to raise `SID_MODULE_TIMEOUT_MS` (50 ms by default) above your time limit.
- **Cache the answer** in the visitor's own `HttpOnly` cookie, size-bounded, with the vendor's refresh and expiry, declared in `optOutCookies`. Never in module-level state.
- **Tests never reach the vendor:** unit tests pass a stub `forwardFetch`; conformance cases use the stand-in (`conformance/src/upstream-stand-in.ts`), where you add the vendor's hosts.

## Reporting traffic: bots, proxies, internal visitors

Any module can say something about the traffic, and core merges every report into one `ortb2.device.ext.traffic` (spec: [Traffic signal](../../spec/SPEC.md#traffic-signal)). Return it as `traffic`, core's `TrafficReport`:

```ts
run({ request }) {
  return isDeclaredCrawler(request.headers.get('User-Agent')) ? { traffic: { bot: true, botKind: 'declared' } } : undefined;
}
```

- **Fields:** `bot`, `botKind` (`verified`, `declared` or `likely`; it implies `bot`), `proxy` (`datacenter`, `vpn`, `residential`, `tor` or `relay`), `score` (an integer, 1 bot to 99 human) and `internal`. Report only what you know; leave the rest out.
- **Core owns the field.** It merges every module's report and the platform's verdict (`PlatformInfo.traffic`, source `platform`) with most-cautious-wins rules and sets `sources` to the module names. Don't write `ortb2.device.ext.traffic` yourself: if you do, core reads it as your report rather than merging it as is, so you can't override another source.
- **Invalid values are errors:** a wrong type, an unknown `botKind` or `proxy`, a `score` outside 1 to 99, or `bot: false` with a `botKind` makes the module an `error` and none of its output is used.
- **A relay is never a bot.** iCloud Private Relay and similar services carry people's traffic: report `proxy: 'relay'` without `bot`.
- **Consent doesn't gate it:** the signal describes the traffic, not the person, and is returned under GPC, COPPA and opt-out too. That applies to the traffic report only; precise location and identifiers keep their own rules. Don't put personal data in a report, and never store or log it.
- **`SID_SKIP_BOTS`** reads the merged verdict, so your report can stop SharedID minting for bots. Report `verified` or `declared` only when you're sure, and prefer `likely` for heuristics.
- Platform-derived verdicts (a CDN's bot score) belong in `PlatformInfo.traffic`, filled by the adapter, not in a module.

## Tests

- Test each module with the handler (`createHandler({ modules: [module], config: resolveConfig({ SID_MODULES: 'name' }) })`), including every consent skip.
- Add conformance cases (`conformance/cases/module-<name>*.json`) when its output is part of the payload contract, and through `/_sid/sync` for a module that runs there.

## Docs

- **Every module has its own `README.md`** (also its npm page): turning it on, the response shape with JSON examples (when it returns data, and when it doesn't), consent rules, settings and secrets, and troubleshooting. Models: [`ip/README.md`](ip/README.md) and the `ec` vendor module's [`README.md`](../vendor-modules/ec/README.md).
- **Response examples go in the module's README,** not in `docs/responses.md`.
- **Metadata, not shared prose:** add a `sharedidEdge` block to its `package.json` (`kind: "module"`, `name`, `title`, `summary`, `settings`, `routes`; see [Package metadata](../../docs/development.md#package-metadata)), then run `node scripts/docs.mjs --write`. That lists it in the root README, the [module index](../../docs/modules.md#module-index) and the root `AGENTS.md`; don't edit those by hand. `routes` must match the module's own (`npm run check:docs` checks).
- **Its specification** is `spec/modules/<name>.md`, a page of its own, changed with the code; the spec's list of modules is generated from that folder.
