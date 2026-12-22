// Test site: serves a page that loads unmodified Prebid.js (a bundle of the npm package's chunks, bundle-prebid.ts), and answers
// /_sid/* with SharedID Edge (the built core package and the reflect, clickid, gpp, gcm, id5, intentiq, ua and bot modules), on one origin, as a publisher's CDN would.
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { createHandler, resolveConfig, settingsFromEnv, trustedUpstreamFromEnv, withTrustedUpstream, type ForwardFetch, type PlatformInfo, type SharedIdEdgeHandler } from '../packages/core/dist/index.js';
import { botModule } from '../packages/modules/bot/dist/index.js';
import { clickIdModule } from '../packages/modules/clickid/dist/index.js';
import { encryptedIpModule } from '../packages/modules/encrypted-ip/dist/index.js';
import { gcmModule } from '../packages/modules/gcm/dist/index.js';
import { gppModule } from '../packages/modules/gpp/dist/index.js';
import { reflectModule } from '../packages/modules/reflect/dist/index.js';
import { uaModule } from '../packages/modules/ua/dist/index.js';
import { id5Module } from '../packages/vendor-modules/id5/dist/index.js';
import { intentiqModule } from '../packages/vendor-modules/intentiq/dist/index.js';

// The live test site's files (site/public): the page, its scripts, the demo (demo/) and the Prebid.js bundle
// bundle-prebid.ts builds into prebid/ (Playwright's webServer command runs it first).
const siteRoot = join(import.meta.dirname, 'site', 'public');
const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json' };
const port = Number(process.env['PORT'] ?? 4310);
// No pixel caching, so every visit reaches the endpoint and the tests can observe it. The reflect module runs on
// /sync, so Prebid.js's pixel call refreshes pbjs-unifiedid (Prebid.js's Unified ID) and keeps _ga; so does clickid, which keeps ad click IDs from the
// landing page's URL (the pixel call's Referer). The opt-in gpp module reads the US opt-outs in the gpp and gpp_sid
// parameters Prebid.js adds to the pixel call with pixelConsent: true. The live deployments don't build it, so the
// tests that need it run locally only. So does the opt-in gcm module, with the Google Consent Mode denials in the
// gcm_* parameters Prebid.js adds with consentManagementGcm. ua and bot (with missingHeaders) answer /_sid/v1's device data and traffic
// signal, as on the live platform-module deployments, with SID_SKIP_BOTS=declared: a client that names itself as a bot
// gets no SharedID from /_sid/v1 (ua, which declares it, runs there only), and the tests check the browsers aren't taken
// for one. The opt-in encrypted-ip module encrypts the client's address (PLATFORM's, below) to the live demo's test
// recipient, here with the public key of RFC 9180's published test vectors, whose private key is public too: the
// tests decrypt with it.
// The id5 vendor module, against a stub of ID5's fetch endpoint in this process: the handler's forwardFetch, as in the
// module's unit tests, so the server's request to ID5 never leaves this process and the browser never sees it. Core
// still applies its checks (ID5's declared hosts, https) before calling it. The stub answers with one EID,
// ID5*e2e-stub. tests/prebid-sharedid.spec.ts checks what the browser gets; what the stub receives is checked by the
// module's unit tests and the conformance suite (conformance/src/id5-checks.ts).
const id5Stub: ForwardFetch = async request => {
  const url = new URL(request.url);
  if (url.hostname !== 'id5-sync.com' && url.hostname !== 'api.id5-sync.com') return new Response(null, { status: 404 });
  await request.arrayBuffer();
  return Response.json({
    ids: { id5id: { eid: { source: 'id5-sync.com', uids: [{ id: 'ID5*e2e-stub', atype: 1, ext: { linkType: 2 } }] } } },
    signature: 'e2e-signature',
    cache_control: { max_age_sec: 7200 }
  });
};
// The intentiq vendor module the same way: a stub of IntentIQ's ProfilesEngineServlet in this process, answering with one
// EID, IIQ*e2e-stub, and a two-hour cttl. The partner token is made up. What the stub receives is checked by the module's
// unit tests and the conformance suite (conformance/src/intentiq-checks.ts).
const IIQ_HOSTS = new Set(['be-api-s2s.intentiq.com', 'be-api-s2s-gdpr.intentiq.com', 'be-api-s2s-apac.intentiq.com']);
const intentiqStub: ForwardFetch = request => {
  if (!IIQ_HOSTS.has(new URL(request.url).hostname)) return Promise.resolve(new Response(null, { status: 404 }));
  return Promise.resolve(Response.json({ data: { eids: [{ source: 'intentiq.com', uids: [{ id: 'IIQ*e2e-stub', atype: 1 }] }] }, cttl: 7_200_000, tc: 41 }));
};
const vendorStubs: ForwardFetch = request => (IIQ_HOSTS.has(new URL(request.url).hostname) ? intentiqStub(request) : id5Stub(request));
// Every local visitor connects from 127.0.0.1, which the id5 and intentiq modules never send. This address stands in for the one a
// CDN would report for the visitor (a routable one, as in the conformance cases), for the main site only.
const PLATFORM: PlatformInfo = { clientIp: '203.0.114.7' };
/** The encrypted-ip recipient, a made-up Prebid Server host, as on the live deployments (scripts/encrypted-ip-test-key.mjs). */
const EIP_RECIPIENT = 'eip-test.sharedid.dev';

const handler = createHandler({
  config: resolveConfig({
    // The tests browse http://e2e.sharedid.test through this server as their proxy (playwright.config.ts), and Prebid.js
    // writes _pubcid on sharedid.test, so the endpoint does too, as on the live site with sharedid.dev.
    SID_COOKIE_DOMAIN: 'sharedid.test',
    SID_SYNC_CACHE_SECONDS: '0',
    SID_MODULES: 'reflect,clickid,gpp,gcm,id5,intentiq,ua,bot,encrypted-ip',
    SID_SKIP_BOTS: 'declared',
    // id5 and intentiq wait up to 300 ms for their vendor (here, the stubs), so the module time limit is above it.
    SID_MODULE_TIMEOUT_MS: '1000',
    // Prebid.js's Unified ID cookie as the reflect README's walkthrough configures it: host-only, as the User ID module
    // writes it, readable by script, and restored from the keeper; and its consent hash, pbjs-unifiedid_cst, which the
    // User ID module reads on every page view (a missing one makes it fetch and write the ID again); and LiveIntent's
    // first-party ID, _lc2_fpi (and _lc2_fpi_meta), on the cookie domain, as LiveConnect writes them, the saved ID
    // winning over a new one LiveConnect mints when the cookie is gone; and Lotame's profile ID, _cc_id, on the cookie
    // domain, where the Panorama ID module writes it (its root domain), as the reflect README's Lotame section says;
    // and Criteo's cto_bidid and cto_bundle, on the cookie domain where the Criteo ID module writes them, and Teads'
    // host-only _tfpvi, as the reflect README's Criteo and Teads sections say.
    SID_MODULE_CONFIG: JSON.stringify({
      reflect: { cookies: [{ name: 'pbjs-unifiedid', maxAgeDays: 365, domain: 'host-only', httpOnly: false, restore: true }, { name: 'pbjs-unifiedid_cst', maxAgeDays: 365, domain: 'host-only', httpOnly: false, restore: true }, { name: '_lc2_fpi', maxAgeDays: 400, httpOnly: false, restore: true, prefer: 'backup' }, { name: '_lc2_fpi_meta', maxAgeDays: 400, httpOnly: false, restore: true }, { name: '_cc_id', maxAgeDays: 270, httpOnly: false, restore: true }, { name: 'cto_bidid', maxAgeDays: 390, httpOnly: false, restore: true }, { name: 'cto_bundle', maxAgeDays: 390, httpOnly: false, restore: true }, { name: '_tfpvi', maxAgeDays: 365, domain: 'host-only', httpOnly: false, restore: true }, { name: '_ga', maxAgeDays: 400, restore: true }] },
      // ID5's test partner, and the cache cookie on the cookie domain.
      id5: { partner: 173, domain: 'sharedid.test' },
      // The cache cookie on the cookie domain; the partner token is in SID_MODULE_SECRETS, below.
      intentiq: { domain: 'sharedid.test' },
      bot: { missingHeaders: true },
      'encrypted-ip': { pbs: { [EIP_RECIPIENT]: { key: { keys: [{ kty: 'OKP', crv: 'X25519', kid: 'rfc9180', x: 'OUjP4K0d22ldeA5ZB3GV2mxWUGsCcyl5SrAryoCBXE0' }] } } } }
    }),
    SID_MODULE_SECRETS: JSON.stringify({ intentiq: { partner: 'e2e-test-token' } })
  }),
  modules: [reflectModule, clickIdModule, gppModule, gcmModule, id5Module, intentiqModule, uaModule, botModule, encryptedIpModule],
  forwardFetch: vendorStubs
});

// SID_COOKIE_DOMAIN=auto and the fixed settings beside it (tests/cookie-domain-auto.spec.ts), each on its own site, local
// runs only. The page adds pixelCookieDomain: true with ?pixelCookieDomain=1.
const sites = new Map<string, SharedIdEdgeHandler>([
  ['auto.sharedid.test', createHandler({ config: resolveConfig({ SID_COOKIE_DOMAIN: 'auto', SID_SYNC_CACHE_SECONDS: '0' }) })],
  ['fixed.sharedid.test', createHandler({ config: resolveConfig({ SID_COOKIE_DOMAIN: 'fixed.sharedid.test', SID_SYNC_CACHE_SECONDS: '0' }) })],
  ['hostonly.sharedid.test', createHandler({ config: resolveConfig({ SID_COOKIE_DOMAIN: 'host-only', SID_SYNC_CACHE_SECONDS: '0' }) })]
]);

// An upstream operator's endpoint (sid.upstream.test) in trusted-upstream mode with SID_COOKIE_DOMAIN=auto, serving the
// publisher sites www.pub-a.test and www.pub-b.test. For those, this server is also the publisher's CDN: it forwards
// /_sid/* to the endpoint with the shared secret and the site in X-Forwarded-Host, as docs/upstream-operators.md says.
const UPSTREAM_SECRET = 'e2e-upstream-0123456789abcdef0123456789abcdef';
const upstreamEnv = {
  SID_UPSTREAM_SECRETS: JSON.stringify([UPSTREAM_SECRET]),
  SID_LOCATION_HEADERS: JSON.stringify({ country: 'x-sid-country' }),
  SID_COOKIE_DOMAIN: 'auto',
  SID_SYNC_CACHE_SECONDS: '0',
  SID_HOSTS: JSON.stringify({ 'www.pub-a.test': {}, 'www.pub-b.test': {} })
};
const upstream = withTrustedUpstream(createHandler(settingsFromEnv(upstreamEnv, { requireCookieDomain: true })), trustedUpstreamFromEnv(upstreamEnv));

/** The handler for a site, and the request it gets: as sent, or through the publisher's CDN to the upstream endpoint. */
function route(url: URL, headers: Headers): [SharedIdEdgeHandler, Request] {
  const site = sites.get(url.hostname);
  if (site !== undefined) return [site, new Request(url, { headers })];
  if (url.hostname === 'www.pub-a.test' || url.hostname === 'www.pub-b.test') {
    for (const name of ['x-sid-upstream-auth', 'x-forwarded-host', 'x-sid-country']) headers.delete(name);
    headers.set('x-sid-upstream-auth', UPSTREAM_SECRET);
    headers.set('x-forwarded-host', url.hostname);
    headers.set('x-sid-country', 'US');
    return [upstream, new Request(new URL(url.pathname + url.search, 'http://sid.upstream.test'), { headers })];
  }
  return [handler, new Request(url, { headers })];
}

/** The file under site/public a path names (a folder's index.html for a path ending in /), or undefined. */
function siteFile(pathname: string): string | undefined {
  const file = normalize(join(siteRoot, pathname.endsWith('/') ? `${pathname}index.html` : pathname));
  if (!file.startsWith(siteRoot + sep) || TYPES[extname(file)] === undefined) return undefined;
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

const server = createServer((req, res) => {
  // As the browsers' proxy, the server gets absolute URLs (http://e2e.sharedid.test/...); requests tunnelled with CONNECT
  // (below) and Playwright's readiness check get a path, with the host in the Host header.
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${String(port)}`}`);
  if (url.pathname.startsWith('/_sid/')) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    const [siteHandler, request] = route(url, headers);
    void siteHandler(request, siteHandler === handler ? PLATFORM : {}).then(async response => {
      const out: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => { if (key !== 'set-cookie') out[key] = value; });
      out['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
    });
    return;
  }
  // A missing file is a 404; any other path gets the test page.
  const found = siteFile(url.pathname);
  if (found === undefined && extname(url.pathname) !== '') {
    res.writeHead(404).end();
    return;
  }
  const file = found ?? join(siteRoot, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});

// page.request (Playwright's APIRequestContext) tunnels through the proxy with CONNECT, even for http: loop the tunnel
// back into this server.
server.on('connect', (_req, client, head) => {
  const upstream = connect(port, '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
});

server.listen(port, '127.0.0.1', () => {
  console.log(`e2e site on http://127.0.0.1:${String(port)}`);
});
