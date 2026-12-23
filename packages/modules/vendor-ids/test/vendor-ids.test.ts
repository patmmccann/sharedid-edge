import { createHandler, defineModule, resolveConfig, type ConsentRestrictions, type PayloadV1 } from '@sharedid-edge/core';
import { describe, expect, it } from 'vitest';
import { OPT_OUT, VENDOR_SPECS, vendorIdsModule, vendorIdsSettings, vendorUid } from '../src/index.js';

const SHAREDID = 'c29cb2ae-769d-42f6-891a-f53cadee823d';
const NOW = Date.now();
const LATER = NOW + 3_600_000;
const TDID = '8a7c1b4e-2d3f-4a5b-9c6d-7e8f9a0b1c2d';
const CRITEO = 'Tc2lEF9kWkM1a1Ywd3hReEJ3VGtPNFZjQWlXSE0lM0QlM0Q';
const ID5 = 'ID5*stub-universal-id';
const UID2 = 'AgAAAAVacu1uAxgAxH+HJ8+nWlS2H4uVqr6i+HBDCNREHD8WKsio/x7D8xXFuq1cJycUU86yXfTH9Xe/4C8KkH+7UCiU7uQxhyD7Qxnv251pEs6K8oK+BPLYR+8BLY/sJKesa/koKwx1FHgUzIBum582tSy2Oo+7C6wYUaaV4QcLr/4LPA==';
const UID2_SDK = 'A4AAAAzLq0ruOIvtJ7XaE8AbTCa+YYoA3uWKp8V8Oh6VYQr8T0B8lsGdBZhAnqDuqmVAHwOn+bOoMSERp7r0mIs9nqv5iU0r9tFQkTOAGdhtx1hd3OZrz2dYjhPf1xzsmUyfyGJmNI+O5tDVL1FPXDoXCfNh9Hk2W5JxbnXt9g==';

const unifiedCookie = encodeURIComponent(JSON.stringify({ TDID, TDID_LOOKUP: 'TRUE', TDID_CREATED_AT: '2026-11-01T00:00:00' }));
const id5Cookie = encodeURIComponent(JSON.stringify({ universal_uid: ID5, signature: 'sig', ext: { linkType: 2 } }));
const uid2Cookie = encodeURIComponent(JSON.stringify({
  originalToken: { advertising_token: UID2, identity_expires: LATER, refresh_expires: LATER },
  latestToken: { advertising_token: UID2, identity_expires: LATER, refresh_expires: LATER }
}));
const ALL = `cto_bidid=${CRITEO}; pbjs-unifiedid=${unifiedCookie}; id5id=${id5Cookie}; __uid2_advertising_token=${uid2Cookie}`;

const CRITEO_EID = { source: 'criteo.com', uids: [{ id: CRITEO, atype: 1 }] };
const UNIFIED_EID = { source: 'adserver.org', uids: [{ id: TDID, atype: 1, ext: { rtiPartner: 'TDID' } }] };
const ID5_EID = { source: 'id5-sync.com', uids: [{ id: ID5, atype: 1, ext: { linkType: 2 } }] };
/** An `ids.id5id` entry in ID5's current format. */
const id5Entry = (id: unknown, ext: unknown = { linkType: 2, pba: 'x' }): unknown => ({ eid: { source: 'id5-sync.com', uids: [{ id, atype: 1, ext }] } });
/** An `id5id` cookie in ID5's current format, with `fields` added. */
const id5Ids = (fields: Record<string, unknown>, id: unknown = ID5): string => encodeURIComponent(JSON.stringify({ ...fields, ids: { id5id: id5Entry(id, id === ID5 ? undefined : {}) }, signature: 'sig' }));
const id5IdsCookie = id5Ids({ universal_uid: 'ID5*legacy-universal-id' });
const UID2_EID = { source: 'uidapi.com', uids: [{ id: UID2, atype: 3 }] };
const SHAREDID_EID = { source: 'pubcid.org', uids: [{ id: SHAREDID, atype: 1 }] };
const EVERY_VENDOR = { criteo: {}, unifiedid: {}, id5: {}, uid2: {} };

function handler(settings: Record<string, unknown> = EVERY_VENDOR, env: Record<string, string> = {}): ReturnType<typeof createHandler> {
  return createHandler({
    config: resolveConfig({ SID_MODULES: 'vendor-ids', SID_MODULE_CONFIG: JSON.stringify({ 'vendor-ids': settings }), ...env }),
    modules: [vendorIdsModule],
    mintId: () => SHAREDID
  });
}

async function v1(path: string, cookies: string, headers: Record<string, string> = {}, settings?: Record<string, unknown>): Promise<PayloadV1> {
  const response = await handler(settings)(new Request(`https://www.example.com${path}`, { headers: { cookie: cookies, ...headers } }), {});
  return await response.json() as PayloadV1;
}

/** The EIDs from the module, without the SharedID's. */
const vendorEids = (payload: PayloadV1): PayloadV1['eids'] => payload.eids.filter(eid => eid.source !== 'pubcid.org');

/**
 * A minimal TCF v2 TC string: a core segment with purpose consents and vendor consents, and a publisher TC segment
 * consenting to Purposes 1 and 2 (so the SharedID itself may be stored).
 */
function tc(purposes: readonly number[], vendors: readonly number[]): string {
  const bits: number[] = [];
  const push = (value: number, length: number): void => { for (let bit = length - 1; bit >= 0; bit--) bits.push((value >> bit) & 1); };
  push(2, 6);
  while (bits.length < 152) bits.push(0);
  for (let p = 1; p <= 24; p++) bits.push(purposes.includes(p) ? 1 : 0);
  for (let p = 1; p <= 24; p++) bits.push(0);
  while (bits.length < 213) bits.push(0);
  const max = Math.max(0, ...vendors);
  push(max, 16);
  bits.push(0);
  for (let v = 1; v <= max; v++) bits.push(vendors.includes(v) ? 1 : 0);
  push(0, 16);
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

describe('the EIDs', () => {
  it('returns each vendor\'s ID with Prebid.js\'s source and atype, in a fixed order, after the SharedID', async () => {
    const payload = await v1('/_sid/v1', `_pubcid=${SHAREDID}; ${ALL}`);
    expect(payload.eids).toEqual([SHAREDID_EID, CRITEO_EID, UNIFIED_EID, ID5_EID, UID2_EID]);
    expect(payload.ext.modules['vendor-ids']?.status).toBe('ok');
  });

  it('returns only the vendors named in the settings', async () => {
    expect(vendorEids(await v1('/_sid/v1', ALL, {}, { id5: {} }))).toEqual([ID5_EID]);
    expect(vendorEids(await v1('/_sid/v1', `id5id=${id5IdsCookie}`, {}, { id5: {} }))).toEqual([ID5_EID]);
    expect(vendorEids(await v1('/_sid/v1', `id5id=${id5Ids({}, '0')}; id5id_last=${id5Cookie}`, {}, { id5: { cookies: ['id5id', 'id5id_last'] } }))).toEqual([]);
    expect(vendorEids(await v1('/_sid/v1', ALL, {}, { criteo: {}, uid2: {} }))).toEqual([CRITEO_EID, UID2_EID]);
  });

  it('reads the configured cookies instead of the defaults, the first with an ID winning', async () => {
    const settings = { unifiedid: { cookies: ['tdid-a', 'tdid-b'] } };
    expect(vendorEids(await v1('/_sid/v1', ALL, {}, settings))).toEqual([]);
    expect(vendorEids(await v1('/_sid/v1', `tdid-a=not-a-uuid; tdid-b=${unifiedCookie}`, {}, settings))).toEqual([UNIFIED_EID]);
  });

  it('reads the UID2 SDK\'s cookie, after Prebid.js\'s', async () => {
    const sdk = encodeURIComponent(JSON.stringify({ advertising_token: UID2_SDK, refresh_token: 'r', identity_expires: LATER, refresh_expires: LATER }));
    expect(vendorEids(await v1('/_sid/v1', `__uid_2=${sdk}`, {}, { uid2: {} }))).toEqual([{ source: 'uidapi.com', uids: [{ id: UID2_SDK, atype: 3 }] }]);
    expect(vendorEids(await v1('/_sid/v1', `__uid_2=${sdk}; ${ALL}`, {}, { uid2: {} }))).toEqual([UID2_EID]);
  });

  it('leaves a vendor out when any of its cookies holds its opt-out, whatever the others hold', async () => {
    const sdk = encodeURIComponent(JSON.stringify({ advertising_token: UID2_SDK, refresh_token: 'r', identity_expires: LATER, refresh_expires: LATER }));
    const optOut = encodeURIComponent(JSON.stringify({ latestToken: 'optout' }));
    expect(vendorEids(await v1('/_sid/v1', `__uid2_advertising_token=${optOut}; __uid_2=${sdk}`, {}, { uid2: {} }))).toEqual([]);
    expect(vendorEids(await v1('/_sid/v1', `__uid2_advertising_token=${uid2Cookie}; __uid_2=optout`, {}, { uid2: {} }))).toEqual([]);
    const settings = { id5: { cookies: ['id5id', 'id5id_last'] } };
    expect(vendorEids(await v1('/_sid/v1', `id5id=0; id5id_last=${id5Cookie}`, {}, settings))).toEqual([]);
    // An expired token isn't an opt-out: the next cookie is read.
    const expired = encodeURIComponent(JSON.stringify({ latestToken: { advertising_token: UID2, identity_expires: NOW - 1 } }));
    expect(vendorEids(await v1('/_sid/v1', `__uid2_advertising_token=${expired}; __uid_2=${sdk}`, {}, { uid2: {} }))).toEqual([{ source: 'uidapi.com', uids: [{ id: UID2_SDK, atype: 3 }] }]);
  });

  it('reads every copy of a repeated cookie, an opt-out in any copy leaving the vendor out, in either order', async () => {
    const uid2OptOut = encodeURIComponent(JSON.stringify({ latestToken: 'optout' }));
    const tdidOptOut = encodeURIComponent(JSON.stringify({ TDID: '00000000-0000-0000-0000-000000000000' }));
    const pairs: readonly (readonly [string, string, string])[] = [
      ['cto_bidid', CRITEO, '0'],
      ['pbjs-unifiedid', unifiedCookie, tdidOptOut],
      ['id5id', id5Cookie, '0'],
      ['id5id', id5IdsCookie, id5Ids({ privacy: { id5_consent: false } })],
      ['__uid2_advertising_token', uid2Cookie, uid2OptOut]
    ];
    for (const [name, id, optOut] of pairs) {
      expect(vendorEids(await v1('/_sid/v1', `${name}=${id}; ${name}=${optOut}`))).toEqual([]);
      expect(vendorEids(await v1('/_sid/v1', `${name}=${optOut}; ${name}=${id}`))).toEqual([]);
    }
    // A copy with no usable value doesn't hide one with an ID.
    expect(vendorEids(await v1('/_sid/v1', `id5id=not-json; id5id=${id5Cookie}`, {}, { id5: {} }))).toEqual([ID5_EID]);
  });

  it('is empty without vendor cookies', async () => {
    const payload = await v1('/_sid/v1', '');
    expect(vendorEids(payload)).toEqual([]);
    expect(payload.ext.modules['vendor-ids']?.status).toBe('empty');
  });
});

describe('vendorUid', () => {
  it('reads each vendor\'s cookie format', () => {
    expect(vendorUid('criteo', CRITEO, NOW)).toEqual({ id: CRITEO });
    expect(vendorUid('criteo', encodeURIComponent(JSON.stringify({ criteoId: CRITEO })), NOW)).toEqual({ id: CRITEO });
    expect(vendorUid('unifiedid', TDID, NOW)).toEqual({ id: TDID, ext: { rtiPartner: 'TDID' } });
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ universal_uid: ID5 })), NOW)).toEqual({ id: ID5 });
  });

  it('reads ID5\'s ids.id5id.eid format, before universal_uid', () => {
    expect(vendorUid('id5', id5IdsCookie, NOW)).toEqual({ id: ID5, ext: { linkType: 2 } });
    expect(vendorUid('id5', id5Ids({ universal_uid: 'ID5*legacy' }, ID5), NOW)).toEqual({ id: ID5, ext: { linkType: 2 } });
    // An unusable UID there: universal_uid is used; ids without id5id, and no universal_uid: no ID.
    expect(vendorUid('id5', id5Ids({ universal_uid: ID5 }, 42), NOW)).toEqual({ id: ID5 });
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ ids: { other: id5Entry(ID5) } })), NOW)).toBeUndefined();
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ ids: { id5id: { eid: { uids: [] } } } })), NOW)).toBeUndefined();
  });

  it('reads ID5\'s answers keyed by partner under pbjs', () => {
    const partnerCookie = (pbjs: unknown, fields: Record<string, unknown> = {}): string => encodeURIComponent(JSON.stringify({ ...fields, pbjs }));
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: ID5, signature: 'sig', ext: { linkType: 2 } } }), NOW)).toEqual({ id: ID5, ext: { linkType: 2 } });
    expect(vendorUid('id5', partnerCookie({ 173: { ids: { id5id: id5Entry(ID5) } } }), NOW)).toEqual({ id: ID5, ext: { linkType: 2 } });
    // The object's own answer comes first, then the first partner with an ID.
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: 'ID5*partner' } }, { universal_uid: ID5 }), NOW)).toEqual({ id: ID5 });
    expect(vendorUid('id5', partnerCookie({ 1: { signature: 'sig' }, 173: { universal_uid: ID5 } }), NOW)).toEqual({ id: ID5 });
    // Any partner's opt-out is an opt-out, whatever the others hold.
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: '0' } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: ID5 }, 174: { universal_uid: '0' } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: ID5, privacy: { id5_consent: false } } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: ID5, ab_testing: { result: 'control' } } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', partnerCookie({ 173: { ids: { id5id: id5Entry('0') } } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', partnerCookie({ 173: { universal_uid: '0' } }, { universal_uid: ID5 }), NOW)).toBe(OPT_OUT);
    // Partner entries that aren't answers give nothing.
    expect(vendorUid('id5', partnerCookie({ 173: 'ID5*not-an-answer' }), NOW)).toBeUndefined();
    expect(vendorUid('id5', partnerCookie([{ universal_uid: ID5 }]), NOW)).toBeUndefined();
  });

  it('takes each of ID5\'s opt-outs in the ids format for an opt-out', () => {
    expect(vendorUid('id5', id5Ids({ universal_uid: '0' }, '0'), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', id5Ids({}, '0'), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', id5Ids({ universal_uid: '0' }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', id5Ids({ privacy: { id5_consent: false } }), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', id5Ids({ ab_testing: { result: 'control' } }), NOW)).toBe(OPT_OUT);
  });

  it('never returns an opt-out marker as an ID', () => {
    for (const vendor of ['criteo', 'unifiedid', 'id5', 'uid2'] as const) expect(vendorUid(vendor, '0', NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ universal_uid: '0', signature: 'sig' })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ universal_uid: ID5, privacy: { id5_consent: false } })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('unifiedid', encodeURIComponent(JSON.stringify({ TDID: '00000000-0000-0000-0000-000000000000' })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('uid2', encodeURIComponent(JSON.stringify({ originalToken: { advertising_token: UID2, identity_expires: LATER }, latestToken: 'optout' })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('uid2', encodeURIComponent(JSON.stringify({ status: 'optout', identity: 'optout' })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('uid2', encodeURIComponent(JSON.stringify({ advertising_token: 'optout', identity_expires: LATER })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('uid2', 'optout', NOW)).toBe(OPT_OUT);
    expect(vendorUid('criteo', encodeURIComponent(JSON.stringify({ criteoId: '0' })), NOW)).toBe(OPT_OUT);
    expect(vendorUid('unifiedid', encodeURIComponent(JSON.stringify({ TDID: '0' })), NOW)).toBe(OPT_OUT);
  });

  it('leaves out what it can\'t vouch for', () => {
    // ID5's A/B test control group: Prebid.js doesn't expose the ID either.
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ universal_uid: ID5, ab_testing: { result: 'control' } })), NOW)).toBe(OPT_OUT);
    // An expired UID2 token, or one without an expiry (a bare token).
    expect(vendorUid('uid2', encodeURIComponent(JSON.stringify({ latestToken: { advertising_token: UID2, identity_expires: NOW - 1 } })), NOW)).toBeUndefined();
    expect(vendorUid('uid2', encodeURIComponent(JSON.stringify({ latestToken: { advertising_token: UID2 } })), NOW)).toBeUndefined();
    expect(vendorUid('uid2', encodeURIComponent(UID2), NOW)).toBeUndefined();
    // Malformed values.
    expect(vendorUid('unifiedid', 'not-a-uuid', NOW)).toBeUndefined();
    expect(vendorUid('criteo', 'has space', NOW)).toBeUndefined();
    expect(vendorUid('criteo', '%E0%A4%A', NOW)).toBeUndefined();
    expect(vendorUid('criteo', 'x'.repeat(1025), NOW)).toBeUndefined();
    expect(vendorUid('id5', encodeURIComponent('{"universal_uid":'), NOW)).toBeUndefined();
    expect(vendorUid('id5', encodeURIComponent(JSON.stringify({ universal_uid: ID5, ext: { linkType: 'x' } })), NOW)).toEqual({ id: ID5 });
  });
});

describe('consent', () => {
  const omitted = async (path: string, headers: Record<string, string> = {}, cookies = ALL): Promise<void> => {
    expect(vendorEids(await v1(path, cookies, headers))).toEqual([]);
  };

  it('returns nothing on opt-out, GPC or COPPA', async () => {
    await omitted('/_sid/v1', {}, `_pubcid_optout=1; ${ALL}`);
    await omitted('/_sid/v1', { 'Sec-GPC': '1' });
    await omitted('/_sid/v1?coppa=1');
  });

  it('returns nothing with a US Privacy opt-out of sale, in the parameter or the usprivacy cookie', async () => {
    await omitted('/_sid/v1?us_privacy=1YYN');
    await omitted('/_sid/v1', {}, `usprivacy=1YYN; ${ALL}`);
    expect(vendorEids(await v1('/_sid/v1?us_privacy=1YNN', ALL))).toHaveLength(4);
    expect(vendorEids(await v1('/_sid/v1?us_privacy=1YNN', `usprivacy=1YYN; ${ALL}`))).toHaveLength(4); // The parameter wins.
  });

  it('returns nothing with a US opt-out in the GPP string, whether or not the gpp module runs', async () => {
    // US National v2 with SaleOptOut=1 (the gpp module's conformance string).
    await omitted('/_sid/v1?gpp=DBABLA~CVQaAAAAAABA.QA&gpp_sid=7');
    await omitted('/_sid/v1?gpp=not-a-gpp-string&gpp_sid=7');
    expect(vendorEids(await v1('/_sid/v1?gpp=DBABLA~CVQqAAAAAABA.QA&gpp_sid=7', ALL))).toHaveLength(4);
  });

  it('returns nothing where GDPR applies without a TC string, or with one that can\'t be read', async () => {
    await omitted('/_sid/v1?gdpr=1');
    await omitted('/_sid/v1?gdpr=1&gdpr_consent=not-a-tc-string');
  });

  it('returns each TCF vendor\'s ID only with its own vendor consent, Purpose 1 and a use purpose; never UID2 under TCF', async () => {
    const all = tc([1, 2], [21, 91, 131]);
    expect(vendorEids(await v1(`/_sid/v1?gdpr=1&gdpr_consent=${all}`, ALL))).toEqual([CRITEO_EID, UNIFIED_EID, ID5_EID]);
    expect(vendorEids(await v1(`/_sid/v1?gdpr=1&gdpr_consent=${tc([1, 2], [131])}`, ALL))).toEqual([ID5_EID]);
    expect(vendorEids(await v1(`/_sid/v1?gdpr=1&gdpr_consent=${tc([1, 2], [21, 91])}`, ALL))).toEqual([CRITEO_EID, UNIFIED_EID]);
    await omitted(`/_sid/v1?gdpr=1&gdpr_consent=${tc([2], [21, 91, 131])}`);
    await omitted(`/_sid/v1?gdpr=1&gdpr_consent=${tc([1], [21, 91, 131])}`);
    // A TC string applies wherever the visitor is.
    expect(vendorEids(await v1(`/_sid/v1?gdpr=0&gdpr_consent=${tc([1, 2], [91])}`, ALL))).toEqual([CRITEO_EID]);
    expect(vendorEids(await v1(`/_sid/v1?gdpr_consent=${tc([1, 2], [91])}`, ALL))).toEqual([CRITEO_EID]);
  });

  it('returns IDs outside GDPR without a TC string', async () => {
    expect(vendorEids(await v1('/_sid/v1?gdpr=0', ALL))).toEqual([CRITEO_EID, UNIFIED_EID, ID5_EID, UID2_EID]);
  });

  it('returns nothing when a consent module restricts vendors or Purpose 1, but not for userData or other purposes', async () => {
    const restricted = async (restrictions: ConsentRestrictions): Promise<PayloadV1['eids']> => {
      const restrictor = defineModule({ name: 'restrictor', run: () => undefined, restrict: () => restrictions });
      const response = await createHandler({
        config: resolveConfig({ SID_MODULES: 'restrictor,vendor-ids', SID_MODULE_CONFIG: JSON.stringify({ 'vendor-ids': EVERY_VENDOR }) }),
        modules: [restrictor, vendorIdsModule],
        mintId: () => SHAREDID
      })(new Request('https://www.example.com/_sid/v1', { headers: { cookie: ALL } }), {});
      return vendorEids(await response.json() as PayloadV1);
    };
    expect(await restricted({ vendors: 'restrictor: vendors' })).toEqual([]);
    expect(await restricted({ purposes: { 1: 'restrictor: purpose 1' } })).toEqual([]);
    // userData alone, or purposes the vendors' IDs don't need, leave them.
    expect(await restricted({ userData: 'restrictor: user data', purposes: { 3: 'restrictor: purpose 3' } })).toHaveLength(4);
  });
});

describe('settings', () => {
  it('takes {} for the default cookies, or a cookie list', () => {
    expect(vendorIdsSettings({ criteo: {} })).toEqual({ criteo: VENDOR_SPECS.criteo.cookies });
    expect(vendorIdsSettings({ unifiedid: { cookies: ['tdid'] } })).toEqual({ unifiedid: ['tdid'] });
  });

  it('refuses anything else', () => {
    for (const config of [
      {},
      { connectid: {} },
      { criteo: true },
      { criteo: { cookie: 'x' } },
      { criteo: { cookies: [] } },
      { criteo: { cookies: 'cto_bidid' } },
      { criteo: { cookies: ['a b'] } },
      { criteo: { cookies: ['a', 'a'] } },
      { criteo: { cookies: ['a', 'b', 'c', 'd', 'e', 'f'] } }
    ]) expect(() => vendorIdsSettings(config)).toThrow(TypeError);
  });

  it('makes the module an error, without its output, on invalid settings', async () => {
    const payload = await v1('/_sid/v1', ALL, {}, { connectid: {} });
    expect(payload.ext.modules['vendor-ids']?.status).toBe('error');
    expect(vendorEids(payload)).toEqual([]);
  });

  it('sets no cookies', async () => {
    const response = await handler()(new Request('https://www.example.com/_sid/v1', { headers: { cookie: `_pubcid=${SHAREDID}; ${ALL}` } }), {});
    expect(response.headers.getSetCookie().filter(line => !line.startsWith('_pubcid'))).toEqual([]);
  });
});
