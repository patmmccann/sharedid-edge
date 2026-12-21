# Responses

Every route is under `SID_BASE_PATH` (`/_sid` by default). None of them reaches your origin.

## `GET /_sid/sync`: the `pixelUrl` endpoint

A 1×1 GIF (`200`, `Content-Type: image/gif`), plus the cookies:

```http
HTTP/1.1 200 OK
Content-Type: image/gif
Cache-Control: private, max-age=86400        (no-store when no ID was set, or a module asks for it)
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=…; Path=/; SameSite=Lax; Secure; HttpOnly
X-SharedID-Source: param
```

Modules that only set cookies (`reflect`, `ec`) or report to the [traffic signal](modules.md#the-traffic-signal) (`bot`) also run here, and add their cookies and an `X-SharedID-Modules` header with each one's status. Traffic reports count towards [`SID_SKIP_BOTS`](modules.md#no-sharedid-for-bots), as on `/_sid/v1`; anything else they return is ignored. With `SID_COOKIE_DOMAIN=.example.com`, `SID_MODULES=reflect` configured for `pbjs-unifiedid` (host-only) and for `_ga` with `restore`, and a request carrying `_pubcid`, `pbjs-unifiedid` and `_ga`:

```http
HTTP/1.1 200 OK
Cache-Control: private, max-age=86400
Content-Length: 43
Content-Type: image/gif
X-Robots-Tag: noindex
X-SharedID-Modules: reflect=empty
X-SharedID-Source: cookie
Set-Cookie: pbjs-unifiedid=%7B%22TDID%22%3A%226f3c2a1e-8b4d-4e9a-b1c7-0d2e5f8a9b3c%22%7D; Max-Age=31536000; Expires=Wed, 10 Nov 2027 21:57:46 GMT; Path=/; SameSite=Lax; Secure
Set-Cookie: _ga=GA1.1.1234567890.1700000000; Max-Age=34560000; Expires=Wed, 15 Dec 2027 21:57:46 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _sid_keep=eyJfZ2EiOiJHQTEuMS4xMjM0NTY3ODkwLjE3MDAwMDAwMDAifQ; Max-Age=34560000; Expires=Wed, 15 Dec 2027 21:57:46 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Wed, 10 Nov 2027 21:57:46 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Wed, 10 Nov 2027 21:57:46 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

A module that needs to see every sync can keep it out of the browser's cache: the [`clickid`](../packages/modules/clickid/README.md) module reads the landing page from the `Referer`, and a browser would reuse a cached sync on the next landing page. Then `Cache-Control` is `no-store`, and nothing else changes. With `SID_COOKIE_DOMAIN=.example.com` and `SID_MODULES=clickid`, real output:

```http
GET /_sid/sync?id=pubcid%253Ac29cb2ae-769d-42f6-891a-f53cadee823d
Referer: https://www.example.com/shoes?utm_source=google&gclid=EAIaIQobChMIexample_BwE
Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d

HTTP/1.1 200 OK
Cache-Control: no-store
Content-Length: 43
Content-Type: image/gif
X-Robots-Tag: noindex
X-SharedID-Modules: clickid=empty
X-SharedID-Source: cookie
Set-Cookie: _sid_gclid=1794447131.EAIaIQobChMIexample_BwE; Max-Age=7776000; Expires=Wed, 10 Feb 2027 01:32:11 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Fri, 12 Nov 2027 01:32:11 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Fri, 12 Nov 2027 01:32:11 GMT; Path=/; Domain=.example.com; SameSite=Lax; Secure; HttpOnly
```

### Duplicate ID cookies

A browser can hold a host-only `_pubcid` next to the worker's domain one: written before SharedID Edge was deployed, by Prebid.js 11.48.0 and earlier with `storageControl`, or by the WordPress or Drupal plugin without a cookie domain. It then sends both, and the `Cookie` header doesn't say which is which. With `SID_COOKIE_DOMAIN=example.com` and a request carrying two of each ID cookie, the worker keeps the first value (browsers list the older cookie first), refreshes it on the domain, and deletes the host-only copies: the same `Set-Cookie` name with an empty value, `Max-Age=0` and **no `Domain`**, which leaves the domain cookie alone. `HttpOnly` stays on the recovery copy's deletion. Real output:

```http
GET /_sid/sync?id=pubcid%253A0f0e6fd3-2a43-4d0b-9e5b-0c6f5a1f8a10
Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; _pubcid=0f0e6fd3-2a43-4d0b-9e5b-0c6f5a1f8a10; _pubcid_sv=0f0e6fd3-2a43-4d0b-9e5b-0c6f5a1f8a10

HTTP/1.1 200 OK
Cache-Control: private, max-age=86400
Content-Length: 43
Content-Type: image/gif
X-Robots-Tag: noindex
X-SharedID-Source: cookie
Set-Cookie: _pubcid=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Thu, 11 Nov 2027 18:53:36 GMT; Path=/; Domain=example.com; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=c29cb2ae-769d-42f6-891a-f53cadee823d; Max-Age=31536000; Expires=Thu, 11 Nov 2027 18:53:36 GMT; Path=/; Domain=example.com; SameSite=Lax; Secure; HttpOnly
Set-Cookie: _pubcid=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; SameSite=Lax; Secure
Set-Cookie: _pubcid_sv=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; SameSite=Lax; Secure; HttpOnly
```

This is a successful sync that tidies up, not a denial. A response that deletes ID cookies because of opt-out, GPC, COPPA or consent has `X-SharedID-Status: denied: …`, sets no ID, and deletes both the domain and the host-only copies; this one has no `X-SharedID-Status`, and refreshes the domain cookies. `/_sid/v1` does the same, with the JSON payload. With a single cookie of each name, or with `SID_COOKIE_DOMAIN=host-only`, nothing extra is sent.

## `GET /_sid/v1`: the ID and the modules' output

JSON (`Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`), with the same cookies as `/sync`. With `SID_MODULES=ip` and an IPv4 visitor:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }
  ],
  "ortb2": { "device": { "ip": "192.0.2.77" } },
  "ext": { "modules": { "ip": { "ms": 0, "status": "ok" } } }
}
```

An IPv6 visitor gets `"ortb2": { "device": { "ipv6": "2001:db8::7" } }` instead.

With `SID_MODULES=ip,geo`, both modules' output is merged into one `device` object. A visitor in Austin, in winter:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }
  ],
  "ortb2": {
    "device": {
      "ip": "192.0.2.77",
      "geo": { "type": 2, "country": "USA", "region": "TX", "metro": "635", "utcoffset": -360, "city": "Austin", "zip": "78701", "lat": 30.2713, "lon": -97.7426 }
    }
  },
  "ext": { "modules": { "ip": { "ms": 1, "status": "ok" }, "geo": { "ms": 0, "status": "ok" } } }
}
```

The same request with `Sec-GPC: 1` gets no ID, deletes the ID cookies, and returns no IP:

```json
{
  "v": 1,
  "eids": [],
  "ext": { "modules": { "ip": { "ms": 0, "status": "empty" } } }
}
```

With `SID_MODULES=ip,geo`, `geo` still returns the coarse location, without city, postal code or coordinates:

```json
{
  "v": 1,
  "eids": [],
  "ortb2": { "device": { "geo": { "type": 2, "country": "USA", "region": "TX", "metro": "635", "utcoffset": -360 } } },
  "ext": { "modules": { "ip": { "ms": 1, "status": "empty" }, "geo": { "ms": 0, "status": "ok" } } }
}
```

With `SID_MODULES=ua`, Chrome on Windows (sending the default Client Hints) gets device data, and a crawler gets the bot flag:

```json
{
  "ortb2": {
    "device": {
      "sua": {
        "browsers": [{ "brand": "Google Chrome", "version": ["131"] }, { "brand": "Chromium", "version": ["131"] }],
        "platform": { "brand": "Windows" },
        "mobile": 0,
        "source": 1
      },
      "devicetype": 2,
      "os": "Windows"
    }
  },
  "ext": { "modules": { "ua": { "ms": 0, "status": "ok" } } }
}
```

```json
{
  "ortb2": { "device": { "ext": { "traffic": { "bot": true, "botKind": "declared", "sources": ["ua"] } } } },
  "ext": { "modules": { "ua": { "ms": 0, "status": "ok" } } }
}
```

With the [`bot` module](../packages/modules/bot/README.md) (`SID_MODULES=bot`), a request whose browser user agent comes without `Accept-Language` is a likely bot. The **traffic signal** is returned even with `Sec-GPC: 1`, which still rules out the ID:

```json
{
  "v": 1,
  "eids": [],
  "ortb2": { "device": { "ext": { "traffic": { "bot": true, "botKind": "likely", "sources": ["bot"] } } } },
  "ext": { "modules": { "bot": { "ms": 0, "status": "ok" } } }
}
```

With the opt-in [`vendor-ids` module](../packages/modules/vendor-ids/README.md) (`SID_MODULES=vendor-ids`), configured for Criteo and ID5, a visitor whose browser already has Criteo's `cto_bidid` and ID5's `id5id` cookies (written by Prebid.js's User ID modules) gets those IDs as **EIDs** after the SharedID's, each with the `source` and `atype` Prebid.js gives it. Real output:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] },
    { "source": "criteo.com", "uids": [{ "id": "Tc2lEF9kWkM1a1Ywd3hReEJ3VGtPNFZjQWlXSE0lM0QlM0Q", "atype": 1 }] },
    { "source": "id5-sync.com", "uids": [{ "id": "ID5*Xk3sPqL9uYw2", "atype": 1, "ext": { "linkType": 2 } }] }
  ],
  "ext": { "modules": { "vendor-ids": { "ms": 1, "status": "ok" } } }
}
```

- Each vendor is returned only when its own consent allows it: never with GPC, COPPA, the opt-out cookie, a consent provider's refusal, a US Privacy or GPP US opt-out, or where GDPR applies without a TC string; with a TC string, only for a vendor with its own TCF vendor consent. A cookie holding the vendor's opt-out (`id5id` with `universal_uid` `"0"`, a UID2 `optout`) gives no EID. The vendors, cookie formats and rules are in the [module's README](../packages/modules/vendor-ids/README.md).

With the opt-in [`encrypted-ip` module](../packages/modules/encrypted-ip/README.md) (`SID_MODULES=encrypted-ip`), configured for Google and two Prebid Server hosts (the second host's key, with a `max-age` of an hour, fetched two hours earlier), and an IPv4 visitor, the address is returned **encrypted**, once per recipient, in `eip`, never in `ortb2`. Real output:

```json
{
  "v": 1,
  "sharedid": "c29cb2ae-769d-42f6-891a-f53cadee823d",
  "eids": [
    { "source": "pubcid.org", "uids": [{ "id": "c29cb2ae-769d-42f6-891a-f53cadee823d", "atype": 1 }] }
  ],
  "eip": {
    "google": { "value": "cyWZlNXEZe-odZOaF3z_tGMgBc0pVTuNm3-9iNeb-ChzyEIF2qvzjoLs6H2hnyEI1yS79fylVfKtQQ", "kid": "ypXWcw" },
    "pbs": {
      "pbs.example.com": { "value": "2M1YdSXF3iiAZeAHRUb8ltNx_RjKW2E8y1jL80aCrVDW8qK6oUkGQYur0AagsI4HxSYa67jQkZ8bfg", "kid": "2026-11" },
      "pbs.example.org:8443": { "value": "ej4ApgEvaBwytL6CvmpUg6f0XCNoScM1EjSmVDo6iAfQgLx1xX4fCwYhp7U87Alu9iVc43DDuHjxmA", "kid": "k7", "stale": true }
    }
  },
  "ext": { "modules": { "encrypted-ip": { "ms": 1, "status": "ok", "stale": true } } }
}
```

- `eip.google.value` is Google Publisher Tag's [publisher-provided IP address](https://developers.google.com/publisher-tag/guides/unmasked-ip/publisher-provided#encrypt_ip_address), encrypted to [Google's key](https://www.gstatic.com/real-ip/ip_enc_key.json): pass it to `googletag.setConfig({ ipAddress })` ([On the page](prebid.md#encrypted-client-ip-google-publisher-tag-and-prebid-server)).
- `eip.pbs` is keyed by Prebid Server host (the host of the `s2sConfig` endpoint, lower case, with `:port` when it isn't the default), each value encrypted to that host's own key, for Prebid Server's proposed `device.ext.prebid.eip`. **Experimental:** it follows [prebid/prebid-server#5106](https://github.com/prebid/prebid-server/issues/5106) and [prebid/Prebid.js#16281](https://github.com/prebid/Prebid.js/issues/16281), neither shipped yet, and may change.
- Each entry is `{ value, kid, stale? }`: the value is HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)) as unpadded base64url, 67 to 124 characters, different on every request; `kid` names the key it was encrypted to; `stale: true` marks a key past its refresh time (its file's `Cache-Control` `max-age`, or an hour). A recipient without a key, or whose key was fetched over 24 hours ago, is left out, as [Google's guide](https://developers.google.com/publisher-tag/guides/unmasked-ip/publisher-provided#encrypt_ip_address) promises decryption only within 24 hours; the module's report then says `stale`.
- With GPC, COPPA, a US privacy opt-out, the opt-out cookie, a consent provider's refusal, or under GDPR without opt-in to TCF Special Feature 1, there's no `eip` at all, as for the `ip` module's plain address.

| Field | |
| --- | --- |
| `v` | Payload version, `1`. |
| `sharedid` | The SharedID. Absent when storage isn't allowed (opt-out, GPC, COPPA, consent), or for a bot with `SID_SKIP_BOTS`. |
| `eids` | OpenRTB `user.ext.eids`: the SharedID as `pubcid.org` (`atype` 1), then any IDs from modules, each with its vendor's `source` and `atype`. `[]` when there are none. |
| `ortb2` | An OpenRTB 2.x first-party data fragment, merged from every module's output in `SID_MODULES` order, plus the traffic signal in `device.ext.traffic` (which the worker writes from every module's report and, on Cloudflare with Bot Management, the platform's verdict). Absent when there's nothing to return. Pass it to `pbjs.mergeConfig({ ortb2 })`. |
| `eip` | The client IP encrypted per recipient, from the [`encrypted-ip`](../packages/modules/encrypted-ip/README.md) module: `google`, and `pbs` keyed by Prebid Server host (experimental), each `{ value, kid, stale? }`. Absent when there's none. Pass each value to its recipient only, never in `ortb2`. |
| `ext.modules` | One entry per module in `SID_MODULES`: `ms` (time taken) and `status`: `ok` (it returned data), `empty` (nothing to add, for example consent rules out the IP), `skipped` (with a `reason`, such as `not installed` for a name the worker doesn't have), `error` or `timeout`. An optional `stale: true` flag marks missing or old reference data; usable last-good output may still contribute. A [forwarding module](modules.md#modules-that-forward-data) (`tag-gateway`) adds `forwards`: whether this visitor's requests to its paths are passed on, `true` or `false`, and nothing about them. Error details are never returned. See [Scheduled data updates](data-updates.md). |

To read `/v1` from a page on another origin, list that origin in `SID_ALLOWED_ORIGINS` and fetch with `credentials: 'include'`. The response then carries `Access-Control-Allow-Origin: <origin>` and `Access-Control-Allow-Credentials: true`; it never carries `*`.

## A forwarding module's paths

With a [forwarding module](modules.md#modules-that-forward-data) on (the opt-in [`tag-gateway`](../packages/modules/tag-gateway/README.md) module), the paths it owns outside `/_sid` (`/metrics/*`, say) answer with the other service's response, passed on, or with the module's own when privacy signals rule forwarding out (for `tag-gateway`, an empty script or a `204`). Either way they set no SharedID cookie, have `Cache-Control` (`no-store` unless the module allows more), never `Access-Control-*`, and carry `X-SharedID-Forwarding` ([below](#debugging-headers)). The module's README shows its responses.

## `GET /_sid/optout` and `GET /_sid/optin`

`204 No Content`. `/optout` sets `_pubcid_optout=1` and deletes the ID cookies; `/optin` deletes `_pubcid_optout`.

## Errors

Plain text or no body, `Cache-Control: no-store`, no cookies, and nothing from the request:

| Status | Body | When |
| --- | --- | --- |
| `404` | `Not found` | A path under `SID_BASE_PATH` that isn't a route, or (with `SID_HOSTS`) a host the deployment doesn't serve. |
| `405` | none, with `Allow` | A method other than `GET` and `HEAD` (and `OPTIONS` on `/v1`). |
| `414` | none | `/sync` or `/v1` with a path and query over 8192 bytes. |
| `431` | none | `/sync` or `/v1` with a `Cookie` header over 16384 bytes. A server whose own header limit is lower answers first, with its own response. |
| `429` | `Too many requests` | `/sync` or `/v1` refused by the Worker's opt-in [rate limiting bindings](../packages/adapters/cloudflare/README.md#rate-limiting). A platform's own rate limiting rule answers with its own response. |
| `403`, `400` | `Forbidden`, `Bad request` | [Trusted-upstream mode](configuration.md#trusted-upstream-behind-a-publishers-cdn): no secret, or an `X-Forwarded-Host` that isn't one hostname. |
| `411`, `413` | none | A `POST` to a forwarding module's path without `Content-Length`, or with a body over 64 KiB. |
| `502` | `Bad gateway` | A forwarding module's service didn't answer (within 10 seconds), with `X-SharedID-Forwarding: error`. |
| `500` | `SharedID Edge is misconfigured`, or `Internal error` | Invalid settings (the platform's log names the setting), including a forwarding module's path overlapping `SID_BASE_PATH`, or one on a platform that can't forward; or a failure. |

`/optout` and `/optin` never get a `414`, `431` or `429`. See [Abuse protection and cost control](abuse-protection.md).

## Debugging headers

- `X-SharedID-Source`: where the ID came from: `cookie`, `recovery` (restored from the `HttpOnly` copy), `param` (adopted from Prebid.js's `?id=`) or `minted`.
- `X-SharedID-Status: denied: <reason>`: why no ID was set. The reason is `opt-out`, `gpc`, `coppa` or `tcf: …`.
- `X-SharedID-Cookie-Domain` (on `/sync` and `/v1`, with [`SID_COOKIE_DOMAIN=auto`](configuration.md#cookie-domain-auto) only): the domain the cookies were set on, from the request's `cookie_domain`, or why they're host-only: `host-only: no cookie_domain` or `host-only: cookie_domain not this host or a parent`.
- `X-SharedID-Status: skipped: bot`: [`SID_SKIP_BOTS`](modules.md#no-sharedid-for-bots) ruled the ID out. Nothing was set, and nothing deleted.
- `X-SharedID-Forwarding` (on a forwarding module's paths only): `forwarded`, `anonymous` (Global Privacy Control, with the module set to forward without the client IP or location), `blocked: <reason>` (`opt-out`, `coppa`, `gpc`, `tcf: …`, or a consent provider's) or `error`. Never anything about the request.
- `X-SharedID-Modules` (on `/sync` only): each module that ran there, with its status, as in `ext.modules`: `reflect=empty, ec=ok, bot=ok`. Never cookie names, values or error details. `empty` is the normal status for a module that only sets cookies; `bot` is `ok` when it reported something to the traffic signal, which on `/sync` counts only towards `SID_SKIP_BOTS`.
