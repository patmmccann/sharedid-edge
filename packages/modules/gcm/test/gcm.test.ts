import { createHandler, defineModule, preciseLocationDenial, resolveConfig, type EdgeModule, type PayloadV1, type SharedIdEdgeHandler } from '@sharedid-edge/core';
import { describe, expect, it } from 'vitest';
import { GCM_SIGNALS, gcmDenied, gcmModule, gcmRestrictions, gcmSignal } from '../src/index.js';

const UUID = 'c29cb2ae-769d-42f6-891a-f53cadee823d';
// A TC string with publisher consent for purposes 1 and 2, as in the conformance cases.
const TC_ALLOWS = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.eAAAAAAAAA';
// No publisher consent at all.
const TC_DENIES = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.aAAAAAAAAA';
// Consent for vendor 131, purposes 1 and 2 (core and publisher segments) and Special Feature 1 (conformance/cases/module-id5.json).
const TC_VENDOR_131 = 'CAAAAAAAAAAAAAAAAAAAAAAIAMAAAAAAAAAABBgAAAAAAAAAAAAAAAAAAAAAgAAAA.eAAAAAAAAA';
const ALL_GRANTED = 'gcm_ad_storage=granted&gcm_analytics_storage=granted&gcm_ad_user_data=granted&gcm_ad_personalization=granted';

const denied = (query: string): string[] => [...gcmDenied(new URLSearchParams(query))];
const get = (path: string, headers: Record<string, string> = {}): Request => new Request(`https://www.example.com${path}`, { headers });
const handler = (modules: readonly EdgeModule[] = [], names = 'gcm'): SharedIdEdgeHandler =>
  createHandler({ config: resolveConfig({ SID_MODULES: names }), modules: [gcmModule, ...modules] });
const status = async (h: SharedIdEdgeHandler, path: string, headers: Record<string, string> = {}): Promise<string | null> =>
  (await h(get(path, headers))).headers.get('X-SharedID-Status');

describe('reading the gcm_* parameters', () => {
  it('reads each signal denied, and nothing else', () => {
    expect(denied('')).toEqual([]);
    expect(denied('gcm_ad_storage=granted&gcm_analytics_storage=denied&gcm_ad_user_data=granted&gcm_ad_personalization=denied')).toEqual(['analytics_storage', 'ad_personalization']);
    expect(denied('gcm_ad_storage=%20denied%20')).toEqual(['ad_storage']);
    for (const value of ['', 'DENIED', 'Denied', 'granted', '0', '1', 'true', 'false', 'deny']) expect(denied(`gcm_ad_storage=${value}`)).toEqual([]);
    expect(denied('gcm=ad_storage:denied&gcs=G100&gcd=13l3l3l3l1&gcm_security_storage=denied&GCM_AD_STORAGE=denied')).toEqual([]);
    expect(denied(GCM_SIGNALS.map(signal => `gcm_${signal}=denied`).join('&'))).toEqual([...GCM_SIGNALS]);
  });
  it('takes a signal sent more than once as denied if any copy denies it', () => {
    expect(denied('gcm_ad_storage=granted&gcm_ad_storage=denied')).toEqual(['ad_storage']);
    expect(denied('gcm_ad_storage=denied&gcm_ad_storage=granted')).toEqual(['ad_storage']);
    expect(denied('gcm_ad_storage=bad&gcm_ad_storage=granted')).toEqual([]);
  });
});

describe('the signal and the restrictions', () => {
  it('denies storage only on ad_storage', () => {
    expect(gcmSignal(new Set(['ad_storage']))).toEqual({ consent: 'denied', reason: 'ad_storage denied' });
    expect(gcmSignal(new Set(['analytics_storage', 'ad_user_data', 'ad_personalization']))).toBeUndefined();
  });
  it('maps each denial to the restrictions Prebid.js\'s gcmControl and Google\'s TCF mapping give it', () => {
    expect(gcmRestrictions(new Set())).toBeUndefined();
    expect(gcmRestrictions(new Set(['analytics_storage']))).toBeUndefined();
    expect(gcmRestrictions(new Set(['ad_storage']))).toEqual({ userData: undefined, vendors: undefined, purposes: { 1: 'ad_storage denied' } });
    expect(gcmRestrictions(new Set(['ad_user_data']))).toEqual({ userData: 'ad_user_data denied', vendors: 'ad_user_data denied', purposes: { 7: 'ad_user_data denied' } });
    expect(gcmRestrictions(new Set(['ad_personalization']))).toEqual({ userData: undefined, vendors: 'ad_personalization denied', purposes: { 3: 'ad_personalization denied', 4: 'ad_personalization denied' } });
    expect(gcmRestrictions(new Set(['ad_personalization', 'ad_user_data']))?.vendors).toBe('ad_user_data denied');
  });
});

describe('the storage decision', () => {
  it('denies and deletes the ID cookies on ad_storage denied, wherever the visitor is and whatever the TC string, on /sync and /v1', async () => {
    const h = handler();
    for (const query of ['', '&gdpr=0', '&gdpr=1', `&gdpr=1&gdpr_consent=${TC_ALLOWS}`, `&gdpr_consent=${TC_ALLOWS}&gcm_ad_user_data=granted`]) {
      const response = await h(get(`/_sid/sync?id=pubcid:${UUID}&gcm_ad_storage=denied${query}`, { Cookie: `_pubcid=${UUID}; _pubcid_sv=${UUID}` }));
      expect(response.headers.get('X-SharedID-Status')).toBe('denied: gcm: ad_storage denied');
      expect(response.headers.getSetCookie().map(c => c.split(';')[0])).toEqual(['_pubcid=', '_pubcid_sv=']);
    }
    expect(await status(h, '/_sid/sync?gcm_ad_storage=denied', { Cookie: `euconsent-v2=${TC_ALLOWS}` })).toBe('denied: gcm: ad_storage denied');
    const payload = await (await h(get('/_sid/v1?gcm_ad_storage=denied', { Cookie: `_pubcid=${UUID}` }))).json() as PayloadV1;
    expect(payload.sharedid).toBeUndefined();
  });

  it('keeps GPC, COPPA and the opt-out cookie as the reason first', async () => {
    const h = handler();
    expect(await status(h, '/_sid/sync?gcm_ad_storage=denied', { 'Sec-GPC': '1' })).toBe('denied: gpc');
    expect(await status(h, '/_sid/sync?gcm_ad_storage=denied&coppa=1')).toBe('denied: coppa');
    expect(await status(h, '/_sid/sync?gcm_ad_storage=denied', { Cookie: '_pubcid_optout=1' })).toBe('denied: opt-out');
  });

  it('keeps a us_privacy opt-out of sale as the reason first, and still restricts the other modules', async () => {
    expect(await status(handler(), '/_sid/sync?us_privacy=1YYY&gcm_ad_storage=denied')).toBe('denied: us-privacy');
    const probe = defineModule({ name: 'probe', run: ({ consent }) => ({ ortb2: { restricted: consent.restricted ?? null } }) });
    const response = await handler([probe], 'gcm,probe')(get('/_sid/v1?us_privacy=1YYY&gcm_ad_storage=denied&gcm_ad_user_data=denied'));
    expect(response.headers.get('X-SharedID-Status')).toBe('denied: us-privacy');
    expect(((await response.json()) as PayloadV1).ortb2?.['restricted']).toMatchObject({ userData: 'gcm: ad_user_data denied' });
  });

  it('can\'t be lifted by another consent provider\'s grant, before or after it in SID_MODULES', async () => {
    const granting = defineModule({ name: 'yes', consent: () => ({ consent: 'granted' }), run: () => undefined });
    for (const names of ['yes,gcm', 'gcm,yes']) {
      expect(await status(handler([granting], names), '/_sid/sync?gdpr=1&gcm_ad_storage=denied')).toBe('denied: gcm: ad_storage denied');
    }
    let storage: unknown;
    const reader = defineModule({ name: 'reader', run: ({ storage: s }) => { storage = s; return undefined; } });
    await handler([granting, reader], 'yes,gcm,reader')(get('/_sid/v1?gcm_ad_storage=denied'));
    expect(storage).toEqual({ allowed: false, reason: 'gcm: ad_storage denied' });
  });

  it('never grants: granted signals change nothing GDPR, a TC string, GPC or COPPA decides', async () => {
    const h = handler();
    expect(await status(h, `/_sid/sync?gdpr=1&${ALL_GRANTED}`)).toBe('denied: tcf: GDPR applies and there is no TC string');
    expect(await status(h, `/_sid/sync?gdpr=1&gdpr_consent=${TC_DENIES}&${ALL_GRANTED}`)).toBe('denied: tcf: no publisher consent for purpose 1');
    expect(await status(h, `/_sid/sync?${ALL_GRANTED}`, { 'Sec-GPC': '1' })).toBe('denied: gpc');
    expect(await status(h, `/_sid/sync?coppa=1&${ALL_GRANTED}`)).toBe('denied: coppa');
    const set = await h(get(`/_sid/sync?id=pubcid:${UUID}&${ALL_GRANTED}`));
    expect(set.headers.get('X-SharedID-Status')).toBeNull();
    expect(set.headers.getSetCookie()[0]).toMatch(new RegExp(`^_pubcid=${UUID};`));
  });

  it('leaves storage to the other signals when only analytics_storage, ad_user_data or ad_personalization is denied', async () => {
    const h = handler();
    for (const signal of ['analytics_storage', 'ad_user_data', 'ad_personalization']) {
      expect(await status(h, `/_sid/sync?id=pubcid:${UUID}&gcm_${signal}=denied`)).toBeNull();
      expect(await status(h, `/_sid/sync?gdpr=1&gcm_${signal}=denied`)).toBe('denied: tcf: GDPR applies and there is no TC string');
    }
  });

  it('is ignored when gcm isn\'t in SID_MODULES', async () => {
    expect(await status(handler([], 'reflect'), `/_sid/sync?id=pubcid:${UUID}&gcm_ad_storage=denied`)).toBeNull();
  });
});

describe('the restrictions on other modules', () => {
  const vendor = defineModule({
    name: 'vendor', gvlid: 131, purposes: [1], run: () => ({ ortb2: { vendor: 1 } }),
    optOutCookies: () => [{ name: 'vendor_id', value: '', maxAgeSeconds: 0, httpOnly: true }]
  });
  const location = defineModule({ name: 'location', run: ({ consent }) => ({ ortb2: { location: preciseLocationDenial(consent) ?? 'sent' } }) });
  const purposeModules = [1, 7, 4, 9].map(p => defineModule({ name: `p${String(p)}`, purposes: [p], run: () => ({ ortb2: { [`p${String(p)}`]: 1 } }) }));

  it('skips a vendor module wherever the visitor is on ad_user_data or ad_personalization denied, and deletes its cookies', async () => {
    const h = handler([vendor], 'gcm,vendor');
    for (const query of ['', 'gdpr=0&', `gdpr=1&gdpr_consent=${TC_VENDOR_131}&`]) {
      for (const signal of ['ad_user_data', 'ad_personalization']) {
        const response = await h(get(`/_sid/v1?${query}gcm_${signal}=denied`, { Cookie: 'vendor_id=abc' }));
        const payload = await response.json() as PayloadV1;
        expect(payload.ext.modules['vendor']).toEqual({ ms: 0, status: 'skipped', reason: `gcm: ${signal} denied` });
        expect(response.headers.getSetCookie().some(c => c.startsWith('vendor_id=;'))).toBe(true);
      }
    }
    for (const query of [ALL_GRANTED, 'gcm_analytics_storage=denied', `gdpr=1&gdpr_consent=${TC_VENDOR_131}&gcm_ad_user_data=granted`]) {
      expect((await (await h(get(`/_sid/v1?${query}`))).json() as PayloadV1).ortb2).toEqual({ vendor: 1 });
    }
    // A grant never lifts a TCF skip.
    expect((await (await h(get(`/_sid/v1?gdpr=1&${ALL_GRANTED}`))).json() as PayloadV1).ext.modules['vendor']?.reason).toBe('tcf: GDPR applies and there is no TC string');
  });

  it('skips any module declaring a TCF purpose a denied signal maps to, wherever the visitor is', async () => {
    const h = handler(purposeModules, 'gcm,p1,p7,p4,p9');
    const reasons = async (query: string): Promise<Record<string, string | undefined>> => {
      const payload = await (await h(get(`/_sid/v1?${query}`))).json() as PayloadV1;
      return Object.fromEntries(['p1', 'p7', 'p4', 'p9'].map(name => [name, payload.ext.modules[name]?.reason]));
    };
    expect(await reasons('gcm_ad_storage=denied')).toEqual({ p1: 'gcm: ad_storage denied', p7: undefined, p4: undefined, p9: undefined });
    expect(await reasons('gcm_ad_user_data=denied')).toEqual({ p1: undefined, p7: 'gcm: ad_user_data denied', p4: undefined, p9: undefined });
    expect(await reasons('gdpr=0&gcm_ad_personalization=denied')).toEqual({ p1: undefined, p7: undefined, p4: 'gcm: ad_personalization denied', p9: undefined });
    expect(await reasons(`gcm_analytics_storage=denied&${ALL_GRANTED}`)).toEqual({ p1: undefined, p7: undefined, p4: undefined, p9: undefined });
  });

  it('leaves out precise location on ad_user_data denied, even with a TC string that opts in to it; GPC stays the reason first', async () => {
    const h = handler([location], 'gcm,location');
    const sent = async (query: string, headers: Record<string, string> = {}): Promise<unknown> => ((await (await h(get(`/_sid/v1?${query}`, headers))).json()) as PayloadV1).ortb2?.['location'];
    expect(await sent('gcm_ad_user_data=denied')).toBe('gcm: ad_user_data denied');
    expect(await sent(`gdpr=1&gdpr_consent=${TC_VENDOR_131}&gcm_ad_user_data=denied`)).toBe('gcm: ad_user_data denied');
    expect(await sent('gcm_ad_user_data=denied', { 'Sec-GPC': '1' })).toBe('gpc');
    expect(await sent('gcm_ad_storage=denied&gcm_analytics_storage=denied&gcm_ad_personalization=denied&gcm_ad_user_data=granted')).toBe('sent');
    expect(await sent('gdpr=1&gcm_ad_user_data=granted')).toBe('tcf: no TC string');
    // On opt-out too: restrictions don't depend on the SharedID.
    expect(await sent('gcm_ad_user_data=denied', { Cookie: '_pubcid_optout=1' })).toBe('gcm: ad_user_data denied');
  });
});
