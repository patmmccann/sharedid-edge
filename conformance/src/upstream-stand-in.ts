// A local stand-in for the services forwarding modules pass requests on to (Google's tag gateway, `*.fps.goog`), and
// that modules send requests to from `run` (ID5's API, `id5-sync.com` and `api.id5-sync.com`, for the `id5` module;
// IntentIQ's, `be-api-s2s.intentiq.com`, `be-api-s2s-gdpr.intentiq.com` and `be-api-s2s-apac.intentiq.com`, for
// `intentiq`), so
// conformance runs never reach the internet. `installUpstreamStandIn` replaces `globalThis.fetch` in the process (or
// the Worker isolate) that runs the implementation: a request to a stood-in host is answered here, in memory; a request
// to a loopback address goes through as before (the emulators talk to their functions that way); any other request
// throws, so a case can't call out by mistake. The adapters call `fetch` when they forward, at call time, so they get
// this one.
//
// Loaded by `upstream-preload.ts` (`node --import`) in every target process run with Node.js, and imported first by the
// Worker entry point `targets.ts` writes for `wrangler dev`. Web-standard APIs only: workerd runs it too.
//
// **The vendor stubs over the network.** With `CONFORMANCE_ID5_STUB` (or `CONFORMANCE_INTENTIQ_STUB`) in the process's
// environment (a loopback http URL), requests to ID5's (IntentIQ's) hosts aren't answered in memory: they're sent, same
// path, query, headers and body, to that URL, where `id5-stub.ts` (`intentiq-stub.ts`) runs as its own process (the
// Node.js target) or container (the `docker` target), so the server's request really leaves it. This is the only way
// to point those modules at anything but their vendor: it lives here, in a test preload that no build or image includes,
// so the modules' own rules (https on the vendor's hosts) stay as they are.

/** The hosts answered here: Google's tag gateway endpoints, ID5's and IntentIQ's. */
function stoodIn(hostname: string): boolean {
  return hostname === 'fps.goog' || hostname.endsWith('.fps.goog') || isId5(hostname) || isIntentiq(hostname);
}

function isIntentiq(hostname: string): boolean {
  return hostname === 'be-api-s2s.intentiq.com' || hostname === 'be-api-s2s-gdpr.intentiq.com' || hostname === 'be-api-s2s-apac.intentiq.com';
}

function isId5(hostname: string): boolean {
  return hostname === 'id5-sync.com' || hostname === 'api.id5-sync.com';
}

/** A `ua` containing this gets ID5's opt-out from the stand-in (`universal_uid` `"0"`), for the opt-out cases. */
export const ID5_OPT_OUT_MARKER = 'id5-stub-optout';

/**
 * ID5's stand-in: a fetch answer with one EID (`ID5*conformance`, `linkType` 2) whose UID `ext.sent` echoes what the
 * request carried (`partner`, `ip`, `ipv6`, `ua`, `puid`, `s`; `null` when absent), so cases check what was sent
 * through the payload, and `signature` `conformance-signature`. A `ua` containing `ID5_OPT_OUT_MARKER` gets ID5's
 * opt-out instead. Also what `id5-stub.ts` answers.
 */
export async function id5StandIn(request: Request): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await request.text());
    if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
  } catch {
    return new Response('bad request', { status: 400 });
  }
  if (typeof body['ua'] === 'string' && body['ua'].includes(ID5_OPT_OUT_MARKER)) return Response.json({ universal_uid: '0', signature: 'conformance-signature' });
  const sent = Object.fromEntries(['partner', 'ip', 'ipv6', 'ua', 'puid', 's'].map(key => [key, body[key] ?? null]));
  const eid = { source: 'id5-sync.com', uids: [{ id: 'ID5*conformance', atype: 1, ext: { linkType: 2, sent } }] };
  return Response.json({ ids: { id5id: { eid } }, signature: 'conformance-signature', cache_control: { max_age_sec: 7200 } });
}

/** A `uas` containing this gets IntentIQ's opt-out (`isOptedOut: true`) from the stand-in. */
export const INTENTIQ_OPT_OUT_MARKER = 'intentiq-stub-optout';
/** A `uas` containing this gets an answer without IDs (`data: ""`) from the stand-in. */
export const INTENTIQ_EMPTY_MARKER = 'intentiq-stub-empty';

/** A request to IntentIQ as the stub records it: the method, path, query (as an object) and headers (lower-case names). */
export function intentiqRecord(request: Request): Record<string, unknown> {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => { headers[name] = value; });
  return { method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers };
}

/**
 * IntentIQ's stand-in, answering as its `ProfilesEngineServlet` does: one EID (`IIQ*conformance`) whose UID `ext.sent`
 * echoes what the request carried (`dpi`, `ip`, `ipv6`, `uas`, `pcid`, `idtype`, `iiquid`, and the `gdpr-consent`
 * header as `consent`; `null` when absent; not `ref` or `gdpr`, which depend on the target, and which
 * intentiq-checks.ts checks), `cttl` two hours in milliseconds, `tc` and `abTestUuid`. A `uas` containing
 * `INTENTIQ_OPT_OUT_MARKER` gets IntentIQ's opt-out, and one containing `INTENTIQ_EMPTY_MARKER` an answer without IDs.
 * Also what `intentiq-stub.ts` answers.
 */
export function intentiqStandIn(request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams;
  if (request.method !== 'GET' || query.get('at') !== '39') return Promise.resolve(new Response('bad request', { status: 400 }));
  const uas = query.get('uas') ?? '';
  if (uas.includes(INTENTIQ_OPT_OUT_MARKER)) return Promise.resolve(Response.json({ isOptedOut: true, data: '', tc: 4 }));
  if (uas.includes(INTENTIQ_EMPTY_MARKER)) return Promise.resolve(Response.json({ data: '', cttl: 300_000, tc: 2 }));
  const sent = {
    ...Object.fromEntries(['dpi', 'ip', 'ipv6', 'uas', 'pcid', 'idtype', 'iiquid'].map(key => [key, query.get(key)])),
    consent: request.headers.get('gdpr-consent')
  };
  const eid = { source: 'intentiq.com', uids: [{ id: 'IIQ*conformance', atype: 1, ext: { sent } }] };
  return Promise.resolve(Response.json({ data: { eids: [eid] }, cttl: 7_200_000, tc: 41, abTestUuid: 'conformance-ab' }));
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * The stand-in's answer: ID5's for ID5's hosts (`id5StandIn`); otherwise, by the request's path:
 *
 * - `…/healthy`: `ok`, as the gateway's health check;
 * - `…/redirect`: a `302` to another host, which the implementation must return rather than follow;
 * - a path ending in `/` or `.js`, or `…/gtag/js`: a script, cacheable by anyone for 15 minutes (`public`), which the
 *   module makes private;
 * - anything else (a measurement hit): the request it received, as JSON (`method`, `host`, `path`, `query`, `headers`
 *   with lower-case names, `body`), marked cacheable, compressed and readable from any origin, all of which the
 *   implementation must undo. The body isn't actually compressed: the Fetch API hands over decoded bodies, so the
 *   header is all an implementation sees.
 */
export async function upstreamStandIn(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (isId5(url.hostname)) return id5StandIn(request);
  if (isIntentiq(url.hostname)) return intentiqStandIn(request);
  if (url.pathname.endsWith('/healthy')) return new Response('ok', { headers: { 'content-type': 'text/plain' } });
  if (url.pathname.endsWith('/redirect')) return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } });
  if (url.pathname.endsWith('/') || url.pathname.endsWith('.js') || url.pathname.endsWith('/gtag/js')) {
    return new Response('/* stand-in tag */', { headers: { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=900, s-maxage=900' } });
  }
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => { headers[name] = value; });
  const echo = { method: request.method, host: url.host, path: url.pathname, query: url.search, headers, body: await request.text() };
  return new Response(JSON.stringify(echo), {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=60',
      'content-encoding': 'gzip',
      'access-control-allow-origin': '*',
      'x-stand-in': '1'
    }
  });
}

/** The URL a `fetch` call goes to, without reading its body. */
function target(input: string | URL | Request): URL {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
}

/** A vendor stub's URL from the environment variable `name`, when the process has it and it's a loopback http URL (see the top of this file). */
function stubUrl(name: string): URL | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  if (value === undefined || value === '') return undefined;
  const url = new URL(value);
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) throw new TypeError(`conformance: ${name} must be a loopback http URL`);
  return url;
}

/** Sends a request for a vendor to its stub process at `stub`, with the same path, query, headers and body. */
async function toStub(stub: URL, request: Request, original: typeof fetch): Promise<Response> {
  const from = new URL(request.url);
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
  return original(new URL(`${from.pathname}${from.search}`, stub), { method: request.method, headers: request.headers, signal: request.signal, ...(body === undefined ? {} : { body }) });
}

/**
 * Replaces `globalThis.fetch` with one that answers stood-in hosts here (or, for ID5 and IntentIQ with their stub's
 * variable, sends them to the stub process) and refuses anything but loopback.
 */
export function installUpstreamStandIn(): void {
  const original = globalThis.fetch.bind(globalThis);
  const id5 = stubUrl('CONFORMANCE_ID5_STUB');
  const intentiq = stubUrl('CONFORMANCE_INTENTIQ_STUB');
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = target(input);
    if (id5 !== undefined && isId5(url.hostname)) return toStub(id5, new Request(input, init), original);
    if (intentiq !== undefined && isIntentiq(url.hostname)) return toStub(intentiq, new Request(input, init), original);
    if (stoodIn(url.hostname)) return upstreamStandIn(new Request(input, init));
    if (!LOOPBACK.has(url.hostname)) return Promise.reject(new TypeError('conformance: requests may not leave this machine'));
    return original(input, init);
  };
}
