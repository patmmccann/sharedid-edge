import { createHandler, resolveConfig, type ForwardFetch, type PayloadV1, type PlatformInfo } from '@sharedid-edge/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cacheCookieValue,
  intentiqModule,
  intentiqModuleConfig,
  intentiqPartner,
  parseIntentiqReply,
  readCache,
  IIQ_COOKIE,
  IIQ_DEFAULT_CACHE_SECONDS,
  IIQ_EMPTY_SECONDS,
  IIQ_KEEP_SECONDS,
  IIQ_RETRY_SECONDS,
  type IntentiqCache
} from '../src/index.js';

// Every request goes to the stub below; nothing leaves the test. The token is made up.
const TOKEN = 'test-partner-token';
const SHAREDID = 'c29cb2ae-769d-42f6-891a-f53cadee823d';
const NOW = new Date('2026-11-30T12:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
/** A routable address that isn't anyone's documentation range (the conformance suite uses it too). */
const PUBLIC_IP = '203.0.114.7';
const PUBLIC_IPV6 = '2a00:1450:4001:80b::200e';
const UA = 'Mozilla/5.0 (intentiq test)';
const IIQ_EID = { source: 'intentiq.com', uids: [{ id: 'IIQ-stub-id', atype: 1 }] };
const OTHER_EID = { source: 'other-partner.example', uids: [{ id: 'other-id', atype: 3, ext: { stype: 'ppuid' } }] };

interface Sent { readonly url: URL; readonly headers: Headers; readonly method: string }

/** A stub IntentIQ server: records each request and answers with `answer`. */
function iiqStub(answer: (sent: Sent) => Response | Promise<Response> = () => Response.json({
  data: { eids: [IIQ_EID, OTHER_EID] },
  cttl: 3_600_000,
  tc: 41,
  abTestUuid: 'ab-1'
})): { readonly sent: Sent[]; readonly send: ForwardFetch } {
  const sent: Sent[] = [];
  return {
    sent,
    send: async request => {
      const entry = { url: new URL(request.url), headers: request.headers, method: request.method };
      sent.push(entry);
      return answer(entry);
    }
  };
}

function handler(send: ForwardFetch | null, settings: Record<string, unknown> = {}, env: Record<string, string> = {}, secrets: Record<string, unknown> = { partner: TOKEN }): ReturnType<typeof createHandler> {
  return createHandler({
    config: resolveConfig({
      SID_MODULES: 'intentiq',
      SID_MODULE_TIMEOUT_MS: '1000',
      SID_MODULE_CONFIG: JSON.stringify({ intentiq: settings }),
      SID_MODULE_SECRETS: JSON.stringify({ intentiq: secrets }),
      ...env
    }),
    modules: [intentiqModule],
    now: () => NOW,
    mintId: () => SHAREDID,
    ...(send === null ? {} : { forwardFetch: send })
  });
}

const call = (h: ReturnType<typeof createHandler>, path = '/_sid/v1', headers: Record<string, string> = {}, platform: PlatformInfo = { clientIp: PUBLIC_IP }): Promise<Response> =>
  h(new Request(`https://www.example.com${path}`, { headers: { 'User-Agent': UA, ...headers } }), platform);

/** The response's `Set-Cookie` for the cache: its value and attributes (lower-case names). */
function cacheSetCookie(response: Response): { readonly value: string; readonly attributes: Map<string, string> } | undefined {
  for (const line of response.headers.getSetCookie()) {
    const [pair = '', ...attributes] = line.split(';').map(part => part.trim());
    const index = pair.indexOf('=');
    if (pair.slice(0, index) !== IIQ_COOKIE) continue;
    return {
      value: pair.slice(index + 1),
      attributes: new Map(attributes.map(attribute => {
        const at = attribute.indexOf('=');
        return at < 0 ? [attribute.toLowerCase(), ''] : [attribute.slice(0, at).toLowerCase(), attribute.slice(at + 1)];
      }))
    };
  }
  return undefined;
}

const cacheOf = (response: Response): IntentiqCache | undefined => {
  const value = cacheSetCookie(response)?.value;
  return value === undefined || value === '' ? undefined : readCache(value, NOW_S);
};
const cookieFor = (cache: IntentiqCache): string => `${IIQ_COOKIE}=${cacheCookieValue(cache)}`;
const iiqEids = (payload: PayloadV1): readonly unknown[] => payload.eids.filter(eid => eid.source !== 'pubcid.org');

/**
 * A TC string (range-encoded vendors): a core segment with purpose consents, special features and vendor consents, and
 * a publisher TC segment consenting to Purposes 1 and 2 (so the SharedID itself may be stored).
 */
function tc(purposes: readonly number[], vendors: readonly number[], specialFeatures: readonly number[] = []): string {
  const bits: number[] = [];
  const push = (value: number, length: number): void => { for (let bit = length - 1; bit >= 0; bit--) bits.push((value >> bit) & 1); };
  push(2, 6);
  while (bits.length < 140) bits.push(0);
  for (let f = 1; f <= 12; f++) bits.push(specialFeatures.includes(f) ? 1 : 0);
  for (let p = 1; p <= 24; p++) bits.push(purposes.includes(p) ? 1 : 0);
  for (let p = 1; p <= 24; p++) bits.push(0);
  while (bits.length < 213) bits.push(0);
  push(Math.max(0, ...vendors), 16);
  bits.push(1); // range encoding
  push(vendors.length, 12);
  for (const vendor of vendors) {
    bits.push(0);
    push(vendor, 16);
  }
  push(0, 16); // vendor legitimate interests: none
  bits.push(0);
  push(0, 12);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const encode = (segment: readonly number[]): string => {
    const padded = [...segment];
    while (padded.length % 6 !== 0) padded.push(0);
    let out = '';
    for (let i = 0; i < padded.length; i += 6) out += alphabet[padded.slice(i, i + 6).reduce((n, b) => n * 2 + b, 0)] ?? '';
    return out;
  };
  const core = encode(bits);
  bits.length = 0;
  push(3, 3);
  for (let p = 1; p <= 24; p++) bits.push(p <= 2 ? 1 : 0);
  for (let p = 1; p <= 24; p++) bits.push(0);
  push(0, 6);
  return `${core}.${encode(bits)}`;
}

/** IntentIQ (1323) has consent, with Purposes 1 and 2 and precise geolocation (Special Feature 1). */
const TC_IIQ = tc([1, 2], [1323], [1]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('intentiqModuleConfig and intentiqPartner', () => {
  it('defaults to the US host, 300 ms, idtype 0 and 12 hours', () => {
    expect(intentiqModuleConfig({})).toEqual({
      region: 'us',
      endpoint: 'https://be-api-s2s.intentiq.com/profiles_engine/ProfilesEngineServlet',
      timeoutMs: 300,
      domain: undefined,
      idtype: 0,
      cacheSeconds: IIQ_DEFAULT_CACHE_SECONDS
    });
  });

  it('picks the host by region, and nothing else names one', () => {
    expect(intentiqModuleConfig({ region: 'eu' }).endpoint).toBe('https://be-api-s2s-gdpr.intentiq.com/profiles_engine/ProfilesEngineServlet');
    expect(intentiqModuleConfig({ region: 'apac' }).endpoint).toBe('https://be-api-s2s-apac.intentiq.com/profiles_engine/ProfilesEngineServlet');
    expect(() => intentiqModuleConfig({ region: 'mars' })).toThrow(/region/);
    expect(() => intentiqModuleConfig({ endpoint: 'https://example.com/' })).toThrow(/unknown setting "endpoint"/);
  });

  it('checks every setting', () => {
    expect(intentiqModuleConfig({ idtype: 3, cacheSeconds: 3600, timeoutMs: 1000, domain: 'auto' })).toMatchObject({ idtype: 3, cacheSeconds: 3600, timeoutMs: 1000, domain: 'auto' });
    expect(() => intentiqModuleConfig({ idtype: 4 })).toThrow(/idtype/);
    expect(() => intentiqModuleConfig({ cacheSeconds: 100 })).toThrow(/cacheSeconds/);
    expect(() => intentiqModuleConfig({ cacheSeconds: 86_401 })).toThrow(/cacheSeconds/);
    expect(() => intentiqModuleConfig({ timeoutMs: 5 })).toThrow(/timeoutMs/);
    expect(() => intentiqModuleConfig({ domain: 'not a domain' })).toThrow(/domain/);
  });

  it('needs the partner token as a secret, and never says what it was', () => {
    expect(intentiqPartner({ partner: TOKEN })).toBe(TOKEN);
    expect(() => intentiqPartner({})).toThrow(/partner token/);
    let message = '';
    try {
      intentiqPartner({ partner: 'has spaces in it' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/partner token/);
    expect(message).not.toContain('has spaces');
  });
});

describe('parseIntentiqReply', () => {
  it('reads data.eids, intentiq.com first, and the TTL in seconds from cttl in milliseconds', () => {
    expect(parseIntentiqReply({ data: { eids: [OTHER_EID, IIQ_EID] }, cttl: 7_200_000 })).toEqual({ kind: 'id', eids: [IIQ_EID, OTHER_EID], ttlSeconds: 7200 });
  });

  it('treats data "" (no IDs) as none, keeping the TTL, at least a minute', () => {
    expect(parseIntentiqReply({ data: '', cttl: 1000 })).toEqual({ kind: 'none', ttlSeconds: 60 });
    expect(parseIntentiqReply({ data: { eids: [] } })).toEqual({ kind: 'none', ttlSeconds: undefined });
  });

  it('reads isOptedOut as IntentIQ\'s opt-out', () => {
    expect(parseIntentiqReply({ isOptedOut: true, data: { eids: [IIQ_EID] } })).toEqual({ kind: 'optout', ttlSeconds: undefined });
  });

  it('drops invalid EIDs and SharedID\'s own sources, and caps their number', () => {
    const reply = parseIntentiqReply({
      data: {
        eids: [
          { source: 'pubcid.org', uids: [{ id: SHAREDID }] },
          { source: 'bad source!', uids: [{ id: 'x' }] },
          { source: 'no-uids.example', uids: [] },
          { source: 'bad-atype.example', uids: [{ id: 'x', atype: 9 }] },
          { source: 'Upper.Example', uids: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }] },
          ...Array.from({ length: 10 }, (_, i) => ({ source: `s${String(i)}.example`, uids: [{ id: String(i) }] }))
        ]
      }
    });
    expect(reply?.kind).toBe('id');
    const eids = reply?.kind === 'id' ? reply.eids : [];
    expect(eids).toHaveLength(8);
    expect(eids[0]).toEqual({ source: 'upper.example', uids: [{ id: 'a', atype: 1 }, { id: 'b', atype: 1 }, { id: 'c', atype: 1 }] });
  });

  it('is undefined for anything that isn\'t an object', () => {
    expect(parseIntentiqReply('nope')).toBeUndefined();
    expect(parseIntentiqReply([])).toBeUndefined();
  });
});

describe('the intentiq module', () => {
  it('sends the documented request and returns IntentIQ\'s EIDs, cached for the TTL', async () => {
    const stub = iiqStub();
    const response = await call(handler(stub.send), '/_sid/v1?gdpr=1&gdpr_consent=' + TC_IIQ + '&us_privacy=1YNN', { Cookie: `_pubcid=${SHAREDID}` });
    const payload = await response.json() as PayloadV1;
    expect(iiqEids(payload)).toEqual([IIQ_EID, OTHER_EID]);
    expect(payload.ext.modules['intentiq']).toMatchObject({ status: 'ok', forwards: true });
    expect(stub.sent).toHaveLength(1);
    const { url, headers, method } = stub.sent[0] ?? expect.unreachable();
    expect(method).toBe('GET');
    expect(`${url.origin}${url.pathname}`).toBe('https://be-api-s2s.intentiq.com/profiles_engine/ProfilesEngineServlet');
    expect([...url.searchParams]).toEqual([
      ['at', '39'], ['mi', '10'], ['dpi', TOKEN], ['pt', '17'], ['dpn', '1'], ['srvrReq', 'true'],
      ['ip', PUBLIC_IP], ['uas', UA], ['ref', 'www.example.com'], ['pcid', SHAREDID], ['idtype', '0'],
      ['gdpr', '1'], ['us_privacy', '1YNN']
    ]);
    expect(url.search).toContain('uas=Mozilla%2F5.0%20(intentiq%20test)');
    expect(headers.get('gdpr-consent')).toBe(TC_IIQ);
    expect([...headers.keys()]).toEqual(['gdpr-consent']);
    const set = cacheSetCookie(response);
    expect(set?.attributes.has('httponly')).toBe(true);
    expect(set?.attributes.get('max-age')).toBe(String(3600 + IIQ_KEEP_SECONDS));
    expect(cacheOf(response)).toEqual({ r: NOW_S + 3600, k: 'id', e: [IIQ_EID, OTHER_EID] });
    // The token is in the request only: never in the answer or its cookie.
    expect(JSON.stringify(payload)).not.toContain(TOKEN);
    expect(response.headers.getSetCookie().join()).not.toContain(TOKEN);
  });

  it('sends IPv6, the idtype setting, GPP and the EU host; no gdpr or header without GDPR or a TC string', async () => {
    const stub = iiqStub();
    await call(handler(stub.send, { region: 'eu', idtype: 3 }), '/_sid/v1?gpp=DBABLA~CVQqAAAAAABA.QA&gpp_sid=7', { Cookie: `_pubcid=${SHAREDID}` }, { clientIp: PUBLIC_IPV6 });
    const { url, headers } = stub.sent[0] ?? expect.unreachable();
    expect(url.hostname).toBe('be-api-s2s-gdpr.intentiq.com');
    expect(url.searchParams.get('ipv6')).toBe(PUBLIC_IPV6);
    expect(url.searchParams.has('ip')).toBe(false);
    expect(url.searchParams.get('idtype')).toBe('3');
    expect(url.searchParams.get('gpp')).toBe('DBABLA~CVQqAAAAAABA.QA');
    expect(url.searchParams.get('gpp_sid')).toBe('7');
    expect(url.searchParams.has('gdpr')).toBe(false);
    expect(headers.has('gdpr-consent')).toBe(false);
  });

  it('sends gdpr=0 where GDPR doesn\'t apply', async () => {
    const stub = iiqStub();
    await call(handler(stub.send), '/_sid/v1?gdpr=0');
    expect(stub.sent[0]?.url.searchParams.get('gdpr')).toBe('0');
  });

  it('answers from the cache until it expires, with no request', async () => {
    const stub = iiqStub();
    const cache: IntentiqCache = { r: NOW_S + 60, k: 'id', e: [IIQ_EID] };
    const response = await call(handler(stub.send), '/_sid/v1', { Cookie: cookieFor(cache) });
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([IIQ_EID]);
    expect(stub.sent).toHaveLength(0);
    expect(cacheSetCookie(response)).toBeUndefined();
  });

  it('once expired, never returns the old EIDs, asks again and sends IntentIQ\'s ID back as iiquid', async () => {
    const stub = iiqStub(() => new Response('oops', { status: 500 }));
    const cache: IntentiqCache = { r: NOW_S - 10, k: 'id', e: [OTHER_EID, IIQ_EID] };
    const response = await call(handler(stub.send), '/_sid/v1', { Cookie: cookieFor(cache) });
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([]);
    expect(stub.sent[0]?.url.searchParams.get('iiquid')).toBe('IIQ-stub-id');
    // The error is backed off for 10 minutes, keeping the EIDs only for iiquid.
    expect(cacheOf(response)).toEqual({ r: NOW_S + IIQ_RETRY_SECONDS, k: 'error', e: [IIQ_EID, OTHER_EID] });
  });

  it('caches an answer without IDs for IntentIQ\'s TTL, or 2 minutes, and returns nothing', async () => {
    const withTtl = await call(handler(iiqStub(() => Response.json({ data: '', cttl: 600_000 })).send));
    expect(iiqEids(await withTtl.json() as PayloadV1)).toEqual([]);
    expect(cacheOf(withTtl)).toEqual({ r: NOW_S + 600, k: 'none' });
    expect(cacheSetCookie(withTtl)?.attributes.get('max-age')).toBe('600');
    const without = await call(handler(iiqStub(() => Response.json({ data: '' })).send));
    expect(cacheOf(without)).toEqual({ r: NOW_S + IIQ_EMPTY_SECONDS, k: 'none' });
    const stub = iiqStub();
    await call(handler(stub.send), '/_sid/v1', { Cookie: cookieFor({ r: NOW_S + 30, k: 'none' }) });
    expect(stub.sent).toHaveLength(0);
  });

  it('caps the TTL with cacheSeconds', async () => {
    const response = await call(handler(iiqStub(() => Response.json({ data: { eids: [IIQ_EID] }, cttl: 30 * 86_400_000 })).send, { cacheSeconds: 900 }));
    expect(cacheOf(response)?.r).toBe(NOW_S + 900);
    const noTtl = await call(handler(iiqStub(() => Response.json({ data: { eids: [IIQ_EID] } })).send));
    expect(cacheOf(noTtl)?.r).toBe(NOW_S + IIQ_DEFAULT_CACHE_SECONDS);
  });

  it('keeps IntentIQ\'s opt-out: no EIDs, and no request until it expires', async () => {
    const response = await call(handler(iiqStub(() => Response.json({ isOptedOut: true, data: '' })).send));
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([]);
    expect(cacheOf(response)).toEqual({ r: NOW_S + IIQ_DEFAULT_CACHE_SECONDS, k: 'optout' });
  });

  it('on a timeout or a network error, returns nothing and leaves the cookie alone', async () => {
    const failing = await call(handler(() => Promise.reject(new TypeError('network'))));
    expect(iiqEids(await failing.json() as PayloadV1)).toEqual([]);
    expect(cacheSetCookie(failing)).toBeUndefined();
    // The stub holds the request, as a runtime's fetch does while it waits, until core aborts it.
    const hang: ForwardFetch = request => new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => { reject(new Error('aborted')); });
    });
    const slow = await call(handler(hang, { timeoutMs: 20 }));
    const payload = await slow.json() as PayloadV1;
    expect(payload.ext.modules['intentiq']?.status).toBe('empty');
    expect(cacheSetCookie(slow)).toBeUndefined();
  });

  it('backs off for 10 minutes on an answer that isn\'t one', async () => {
    for (const body of ['not json', '[]', 'x'.repeat(70_000)]) {
      const response = await call(handler(iiqStub(() => new Response(body)).send));
      expect(cacheOf(response)).toEqual({ r: NOW_S + IIQ_RETRY_SECONDS, k: 'error' });
    }
  });

  it('leaves EIDs out of the cache rather than writing an oversized cookie', async () => {
    const big = Array.from({ length: 8 }, (_, i) => ({ source: `s${String(i)}.example`, uids: [{ id: 'x'.repeat(400) }] }));
    const response = await call(handler(iiqStub(() => Response.json({ data: { eids: [IIQ_EID, ...big] } })).send));
    expect(iiqEids(await response.json() as PayloadV1)).toHaveLength(8);
    const set = cacheSetCookie(response);
    expect(set?.value.length).toBeLessThanOrEqual(3072);
    expect(cacheOf(response)?.e?.[0]).toEqual(IIQ_EID);
  });

  it('runs on /sync too, where only the cache cookie is used', async () => {
    const stub = iiqStub();
    const response = await call(handler(stub.send), '/_sid/sync');
    expect(response.headers.get('content-type')).toBe('image/gif');
    expect(stub.sent).toHaveLength(1);
    expect(cacheOf(response)?.k).toBe('id');
  });

  it('sends nothing from a private or missing client IP, without a user agent, or without the precise-location opt-in', async () => {
    const stub = iiqStub();
    const h = handler(stub.send);
    await call(h, '/_sid/v1', {}, { clientIp: '10.1.2.3' });
    await call(h, '/_sid/v1', {}, {});
    await h(new Request('https://www.example.com/_sid/v1'), { clientIp: PUBLIC_IP });
    await call(h, `/_sid/v1?gdpr=1&gdpr_consent=${tc([1, 2], [1323])}`);
    expect(stub.sent).toHaveLength(0);
  });

  describe('denials: nothing sent, no EIDs, and the cache deleted', () => {
    const cache = cookieFor({ r: NOW_S + 3600, k: 'id', e: [IIQ_EID] });
    const cases: [string, string, Record<string, string>][] = [
      ['GPC', '/_sid/v1', { 'Sec-GPC': '1' }],
      ['the SharedID opt-out', '/_sid/v1', { Cookie: '_pubcid_optout=1' }],
      ['COPPA', '/_sid/v1?coppa=1', {}],
      ['a us_privacy opt-out', '/_sid/v1?us_privacy=1YYN', {}],
      ['a GPP US opt-out', '/_sid/v1?gpp=DBABLA~CVQaAAAAAABA.QA&gpp_sid=7', {}],
      ['GDPR without a TC string', '/_sid/v1?gdpr=1', {}],
      ['GDPR without IntentIQ\'s vendor consent', `/_sid/v1?gdpr=1&gdpr_consent=${tc([1, 2], [131], [1])}`, {}],
      ['a TC string without IntentIQ\'s consent where GDPR doesn\'t apply', `/_sid/v1?gdpr=0&gdpr_consent=${tc([1, 2], [131], [1])}`, {}],
      ['a TC string without purposes 2-10', `/_sid/v1?gdpr=0&gdpr_consent=${tc([1], [1323], [1])}`, {}]
    ];
    for (const [name, path, headers] of cases) {
      it(name, async () => {
        const stub = iiqStub();
        const response = await call(handler(stub.send), path, { ...headers, Cookie: [headers['Cookie'], cache].filter(c => c !== undefined).join('; ') });
        expect(stub.sent).toHaveLength(0);
        expect(iiqEids(await response.json() as PayloadV1)).toEqual([]);
        expect(cacheSetCookie(response)?.value).toBe('');
        expect(cacheSetCookie(response)?.attributes.get('max-age')).toBe('0');
      });
    }

    it('where GDPR applies without IntentIQ\'s consent, core skips the module', async () => {
      const response = await call(handler(iiqStub().send), `/_sid/v1?gdpr=1&gdpr_consent=${tc([1, 2], [131], [1])}`);
      expect((await response.json() as PayloadV1).ext.modules['intentiq']).toMatchObject({ status: 'skipped', reason: 'tcf: no consent for vendor 1323' });
    });
  });

  it('keeps the 10-minute back-off even with cacheSeconds under 10 minutes', async () => {
    const response = await call(handler(iiqStub(() => new Response('oops', { status: 503 })).send, { cacheSeconds: 300 }));
    const set = cacheSetCookie(response)?.value ?? expect.unreachable();
    expect(readCache(set, NOW_S, 300)).toEqual({ r: NOW_S + IIQ_RETRY_SECONDS, k: 'error' });
    const stub = iiqStub();
    await call(handler(stub.send, { cacheSeconds: 300 }), '/_sid/v1', { Cookie: `${IIQ_COOKIE}=${set}` });
    expect(stub.sent).toHaveLength(0);
  });

  it('deletes the cache on a denial even without the partner token', async () => {
    const response = await call(handler(iiqStub().send, {}, {}, {}), '/_sid/v1', { 'Sec-GPC': '1', Cookie: cookieFor({ r: NOW_S + 60, k: 'none' }) });
    expect(cacheSetCookie(response)?.attributes.get('max-age')).toBe('0');
  });

  it('is an error without the partner token, and still deletes the cache on /optout', async () => {
    const response = await call(handler(iiqStub().send, {}, {}, {}));
    expect((await response.json() as PayloadV1).ext.modules['intentiq']?.status).toBe('error');
    const optout = await call(handler(iiqStub().send, { domain: 'example.com' }), '/_sid/optout', { Cookie: cookieFor({ r: NOW_S + 60, k: 'none' }) });
    const set = cacheSetCookie(optout);
    expect(set?.value).toBe('');
    expect(set?.attributes.get('domain')).toBe('.example.com');
  });

  it('ignores a cache that isn\'t valid, or is too far ahead or too old', () => {
    expect(readCache('garbage%', NOW_S)).toBeUndefined();
    expect(readCache(cacheCookieValue({ r: NOW_S + 10, k: 'id' }), NOW_S)).toBeUndefined();
    expect(readCache(cacheCookieValue({ r: NOW_S + 90_000, k: 'none' }), NOW_S)).toBeUndefined();
    expect(readCache(cacheCookieValue({ r: NOW_S - IIQ_KEEP_SECONDS, k: 'none' }), NOW_S)).toBeUndefined();
    expect(readCache(encodeURIComponent(JSON.stringify({ r: NOW_S, k: 'other' })), NOW_S)).toBeUndefined();
    expect(readCache(cacheCookieValue({ r: NOW_S + 10, k: 'none', e: [IIQ_EID] }), NOW_S)).toEqual({ r: NOW_S + 10, k: 'none' });
  });
});

describe('the revocation marker (_pubcid_rv)', () => {
  const OLD_EID = { source: 'intentiq.com', uids: [{ id: 'IIQ-from-before-the-withdrawal', atype: 1 }] };
  const cached = cookieFor({ r: NOW_S + 3600, k: 'id', e: [OLD_EID] });
  const caches = (response: Response): string[] => response.headers.getSetCookie().filter(line => line.startsWith(`${IIQ_COOKIE}=`)).map(line => line.split(';')[0] ?? '');

  it('never returns a cached EID: it asks IntentIQ afresh, without the old ID as iiquid, and replaces the cache', async () => {
    const stub = iiqStub();
    const response = await call(handler(stub.send), '/_sid/v1', { Cookie: `${cached}; _pubcid_rv=1` });
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([IIQ_EID, OTHER_EID]);
    expect(stub.sent).toHaveLength(1);
    expect(stub.sent[0]?.url.searchParams.has('iiquid')).toBe(false);
    // Deleted first, then the fresh answer stored.
    const lines = caches(response);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${IIQ_COOKIE}=`);
    expect(readCache(lines[1]?.slice(IIQ_COOKIE.length + 1) ?? '', NOW_S)?.e).toEqual([IIQ_EID, OTHER_EID]);
  });

  it('never sends an expired cache\'s ID as iiquid either', async () => {
    const stub = iiqStub();
    await call(handler(stub.send), '/_sid/v1', { Cookie: `${cookieFor({ r: NOW_S - 1, k: 'id', e: [OLD_EID] })}; _pubcid_rv=1` });
    expect(stub.sent[0]?.url.searchParams.has('iiquid')).toBe(false);
  });

  it('returns no IntentIQ EID and deletes the cache when it can\'t ask IntentIQ (no client IP)', async () => {
    const stub = iiqStub();
    const response = await call(handler(stub.send), '/_sid/v1', { Cookie: `${cached}; _pubcid_rv=1` }, {});
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([]);
    expect(stub.sent).toHaveLength(0);
    expect(caches(response)).toEqual([`${IIQ_COOKIE}=`]);
  });

  it('deletes the cache on a /sync it doesn\'t run on', async () => {
    const response = await call(handler(iiqStub().send, {}, { SID_SYNC_MODULES: 'none' }), '/_sid/sync', { Cookie: `${cached}; _pubcid_rv=1` });
    expect(caches(response)).toEqual([`${IIQ_COOKIE}=`]);
  });

  it.each([
    ['a /v1 without a client IP', '/_sid/v1', {}],
    ['a /sync it doesn\'t run on', '/_sid/sync', { SID_SYNC_MODULES: 'none' }]
  ])('deletes a host-only cache too on a fixed SID_COOKIE_DOMAIN (%s), so one left from a host-only setup returns nothing', async (_name, path, env) => {
    const response = await call(handler(iiqStub().send, {}, { SID_COOKIE_DOMAIN: 'example.com', ...env }), path, { Cookie: `${cached}; _pubcid_rv=1` }, {});
    const lines = response.headers.getSetCookie().filter(line => line.startsWith(`${IIQ_COOKIE}=`));
    expect(lines.map(line => `${line.split(';')[0] ?? ''} ${/; Domain=([^;]+)/.exec(line)?.[1] ?? 'host-only'}`)).toEqual([`${IIQ_COOKIE}= example.com`, `${IIQ_COOKIE}= host-only`]);
  });

  it('uses the cache as usual without it', async () => {
    const response = await call(handler(iiqStub().send), '/_sid/v1', { Cookie: cached });
    expect(iiqEids(await response.json() as PayloadV1)).toEqual([OLD_EID]);
  });
});
