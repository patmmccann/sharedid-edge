// Checks of the intentiq module's real server-to-server hop that the shared cases can't express, because they need
// several requests in turn, a cache made for the current time, or what IntentIQ's stub received: run after the suite
// against the Node.js server (`npm run conformance`, the stub as a process) and its container image behind nginx
// (`npm run conformance:docker`, the stub as a container next to the server's). The runner plays the browser: it only
// ever calls the server, and reads what the stub got from the stub's `GET /__requests` (intentiq-stub.ts).
//
//   node conformance/dist/intentiq-checks.js --target node|docker
import { argv } from 'node:process';
import { Checks } from './checks.js';
import { startTarget, type TargetName } from './targets.js';
import { INTENTIQ_OPT_OUT_MARKER } from './upstream-stand-in.js';

/** A request as the stub records it (`intentiqRecord`). */
interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
}

interface Payload {
  readonly eids?: readonly { readonly source: string; readonly uids: readonly { readonly id: string }[] }[];
}

const SHAREDID = 'c29cb2ae-769d-42f6-891a-f53cadee823d';
/** Routable, and made local in CI for the docker target's relay (see conformance/AGENTS.md). */
const CLIENT_IP = '203.0.114.7';
const BROWSER = 'Mozilla/5.0 (intentiq checks)';
const TOKEN = 'checks-token';
const CACHE = 'sid_intentiq';
/** Consent for vendor 1323 (IntentIQ), purposes 1 and 2 and Special Feature 1, as in module-intentiq.json. */
const TC_IIQ = 'CAAAAAAAAAAAAAAAAAAAAAAIAMAAAAAAAAAAKVwAQKVgAAAA.eAAAAAAAAA';
/** The same for vendor 131 instead. */
const TC_NOT_IIQ = 'CAAAAAAAAAAAAAAAAAAAAAAIAMAAAAAAAAAABBwAQBBgAAAA.eAAAAAAAAA';

const which = argv[argv.indexOf('--target') + 1];
if (which !== 'node' && which !== 'docker') throw new Error('usage: node intentiq-checks.js --target node|docker');
const targetName: TargetName = which;

const checks = new Checks();
const check = checks.check.bind(checks);

const target = await startTarget(targetName, {
  SID_MODULES: 'intentiq',
  SID_MODULE_CONFIG: JSON.stringify({ intentiq: { timeoutMs: 2000 } }),
  SID_MODULE_SECRETS: JSON.stringify({ intentiq: { partner: TOKEN } }),
  SID_MODULE_TIMEOUT_MS: '3000',
  SID_TRUST_PROXY: 'true'
}, ['vendor-modules']);
try {
  const stubUrl = target.vendorStubs?.['intentiq'];
  if (stubUrl === undefined) throw new Error(`the ${targetName} target has no IntentIQ stub`);
  const recorded = async (): Promise<readonly Recorded[]> => await (await fetch(new URL('/__requests', stubUrl))).json() as Recorded[];
  /** A browser's `/_sid/v1` call: its payload, and the `sid_intentiq` value the answer set (`''` when it deleted it). */
  const page = async (query: string, cookie: string, extra: Record<string, string> = {}): Promise<{ readonly payload: Payload; readonly cache: string | undefined }> => {
    const response = await fetch(new URL(`/_sid/v1${query}`, target.baseUrl), {
      headers: { 'x-forwarded-for': CLIENT_IP, 'cf-connecting-ip': CLIENT_IP, 'user-agent': BROWSER, ...(cookie === '' ? {} : { cookie }), ...extra }
    });
    const set = response.headers.getSetCookie().find(line => line.startsWith(`${CACHE}=`));
    return { payload: await response.json() as Payload, cache: set === undefined ? undefined : set.slice(CACHE.length + 1).split(';')[0] };
  };
  const iiqId = (payload: Payload): string | undefined => payload.eids?.find(eid => eid.source === 'intentiq.com')?.uids[0]?.id;
  const pubcid = `_pubcid=${SHAREDID}`;

  console.log(`# intentiq on ${targetName}: the server's request to IntentIQ's stub`);
  const first = await page('', pubcid);
  const sent = await recorded();
  check('returns the stub\'s IntentIQ EID in /_sid/v1', iiqId(first.payload) === 'IIQ*conformance', JSON.stringify(first.payload));
  check('sets the cache cookie', first.cache !== undefined && first.cache !== '');
  check('the stub got one request', sent.length === 1, JSON.stringify(sent));
  const request = sent[0];
  const query = request?.query ?? {};
  check('a GET to /profiles_engine/ProfilesEngineServlet', request?.method === 'GET' && request.path === '/profiles_engine/ProfilesEngineServlet', JSON.stringify(request));
  check('with the constants and the partner token as dpi', query['at'] === '39' && query['mi'] === '10' && query['pt'] === '17' && query['dpn'] === '1' && query['srvrReq'] === 'true' && query['dpi'] === TOKEN, JSON.stringify(query));
  check('with the client IP, the user agent and the site', query['ip'] === CLIENT_IP && !('ipv6' in query) && query['uas'] === BROWSER && query['ref'] === new URL(target.baseUrl).hostname, JSON.stringify(query));
  check('with the SharedID as pcid, idtype 0', query['pcid'] === SHAREDID && query['idtype'] === '0', JSON.stringify(query));
  check('and no iiquid, gdpr or consent header without them', !('iiquid' in query) && !('gdpr' in query) && request?.headers['gdpr-consent'] === undefined, JSON.stringify(request));

  const withCache = `${pubcid}; ${CACHE}=${first.cache ?? ''}`;
  const again = await page('', withCache);
  check('the cache answers the next request: the EID again', iiqId(again.payload) === 'IIQ*conformance', JSON.stringify(again.payload));
  check('and no second request to the stub', (await recorded()).length === 1);

  console.log(`# intentiq on ${targetName}: nothing sent without consent, and the cache deleted`);
  const before = (await recorded()).length;
  const denials: [string, string, string, Record<string, string>][] = [
    ['GPC', '', withCache, { 'sec-gpc': '1' }],
    ['the SharedID opt-out', '', `_pubcid_optout=1; ${CACHE}=${first.cache ?? ''}`, {}],
    ['COPPA', '?coppa=1', withCache, {}],
    ['a us_privacy opt-out', '?us_privacy=1YYN', withCache, {}],
    ['GDPR without a TC string', '?gdpr=1', withCache, {}],
    ['GDPR without IntentIQ\'s vendor consent', `?gdpr=1&gdpr_consent=${TC_NOT_IIQ}`, withCache, {}]
  ];
  for (const [name, denialQuery, cookie, extra] of denials) {
    const denied = await page(denialQuery, cookie, extra);
    check(`${name}: no IntentIQ EID, and the cache is deleted`, iiqId(denied.payload) === undefined && denied.cache === '', JSON.stringify(denied));
  }
  check('none of these reached the stub', (await recorded()).length === before, JSON.stringify(await recorded()));

  console.log(`# intentiq on ${targetName}: consent under GDPR, iiquid, and IntentIQ's opt-out`);
  const granted = await page(`?gdpr=1&gdpr_consent=${TC_IIQ}`, pubcid);
  const grantedRequest = (await recorded()).at(-1);
  check('GDPR with IntentIQ\'s consent: the EID, gdpr=1, and the TC string in the gdpr-consent header', iiqId(granted.payload) === 'IIQ*conformance' && grantedRequest?.query['gdpr'] === '1' && grantedRequest.headers['gdpr-consent'] === TC_IIQ, JSON.stringify(grantedRequest));

  const expired = encodeURIComponent(JSON.stringify({ r: Math.floor(Date.now() / 1000) - 60, k: 'id', e: [{ source: 'intentiq.com', uids: [{ id: 'IIQ-previous', atype: 1 }] }] }));
  const refreshed = await page('', `${pubcid}; ${CACHE}=${expired}`);
  const refreshRequest = (await recorded()).at(-1);
  check('an expired cache: asked again, with IntentIQ\'s ID from it as iiquid', refreshRequest?.query['iiquid'] === 'IIQ-previous', JSON.stringify(refreshRequest));
  check('and only the new answer\'s EID returned', iiqId(refreshed.payload) === 'IIQ*conformance', JSON.stringify(refreshed.payload));

  const optOutUa = `Mozilla/5.0 (${INTENTIQ_OPT_OUT_MARKER})`;
  const optedOut = await page('', pubcid, { 'user-agent': optOutUa });
  check('IntentIQ\'s opt-out: no EID, and the opt-out cached', iiqId(optedOut.payload) === undefined && optedOut.cache !== undefined && optedOut.cache !== '', JSON.stringify(optedOut));
  const count = (await recorded()).length;
  const afterOptOut = await page('', `${pubcid}; ${CACHE}=${optedOut.cache ?? ''}`, { 'user-agent': optOutUa });
  check('with the opt-out cached, no EID and no new request to the stub', iiqId(afterOptOut.payload) === undefined && (await recorded()).length === count);
} finally {
  await target.stop();
}

checks.done(`intentiq (${targetName})`);
