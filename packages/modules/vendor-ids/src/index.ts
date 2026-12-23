import { cookieValues, defineModule, type ConsentContext, type EdgeModule, type Eid, type ModuleContext, type ModuleResult, type StorageDecision } from '@sharedid-edge/core';
import { gppSignal } from '@sharedid-edge/module-gpp';
import { cookieJsonObject, id5Answers } from '@sharedid-edge/module-reflect';

/**
 * The `vendor-ids` module returns IDs that ad tech vendors already keep in first-party cookies on the publisher's site
 * (Prebid.js's User ID modules write them) as OpenRTB EIDs in `/v1`, for callers that don't run those modules, such as
 * server-side Google Tag Manager or a Prebid Server request built on the server. It reads only the request's cookies,
 * makes no network calls and sets no cookies. Each vendor is off until its settings name it, and each ID is returned only
 * when the vendor's consent allows it and the cookie holds an ID rather than the vendor's opt-out.
 */

/** The vendors the module reads, in the order their EIDs are returned. */
export const VENDORS: readonly ['criteo', 'unifiedid', 'id5', 'uid2'] = Object.freeze(['criteo', 'unifiedid', 'id5', 'uid2'] as const);
export type Vendor = (typeof VENDORS)[number];

/** What the module knows about a vendor: its EID `source` and `atype`, its TCF vendor ID, and its default cookies. */
export interface VendorSpec {
  readonly source: string;
  readonly atype: number;
  /** Its IAB Global Vendor List ID; undefined for an ID that isn't offered under TCF, which is then never returned where GDPR applies or there's a TC string. */
  readonly gvlid: number | undefined;
  readonly cookies: readonly string[];
}

/**
 * Each vendor's EID `source` and `atype`, as Prebid.js's User ID modules give them, its TCF vendor ID, and the cookies
 * those modules (or the vendor's own SDK) write: Criteo's `criteoIdSystem` (`cto_bidid`); The Trade Desk's
 * `unifiedIdSystem` (the storage name is the publisher's choice; `pbjs-unifiedid` is the one Prebid.js's documentation
 * uses); ID5's `id5IdSystem` (`id5id`); UID2's `uid2IdSystem` with `params.storage: 'cookie'` (`__uid2_advertising_token`) and
 * the UID2 SDK (`__uid_2`).
 */
export const VENDOR_SPECS: Readonly<Record<Vendor, VendorSpec>> = Object.freeze({
  criteo: Object.freeze({ source: 'criteo.com', atype: 1, gvlid: 91, cookies: Object.freeze(['cto_bidid']) }),
  unifiedid: Object.freeze({ source: 'adserver.org', atype: 1, gvlid: 21, cookies: Object.freeze(['pbjs-unifiedid']) }),
  id5: Object.freeze({ source: 'id5-sync.com', atype: 1, gvlid: 131, cookies: Object.freeze(['id5id']) }),
  uid2: Object.freeze({ source: 'uidapi.com', atype: 3, gvlid: undefined, cookies: Object.freeze(['__uid2_advertising_token', '__uid_2']) })
});

/** At most this many cookie names per vendor. */
export const MAX_COOKIES = 5;
/** The IAB US Privacy (CCPA) framework's first-party cookie, read when the request has no `us_privacy` parameter. */
export const US_PRIVACY_COOKIE = 'usprivacy';
/** An ID is returned only when it matches this: the characters the vendors' IDs and tokens use, and a bounded length. */
const ID_PATTERN = /^[A-Za-z0-9._~+/=*-]{1,1024}$/;
/** A cookie name: an RFC 6265 token, at most 64 characters. */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
/** The Unified ID (TDID) is a UUID; all zeros is The Trade Desk's opt-out. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TDID_OPT_OUT = '00000000-0000-0000-0000-000000000000';
/** Purposes 2 to 10: at least one must have consent or legitimate interest for an ID to have a use. */
const USE_PURPOSES: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10];
const VENDOR_KEYS: ReadonlySet<string> = new Set(['cookies']);

/** Settings from `SID_MODULE_CONFIG["vendor-ids"]`: the vendors turned on, each with the cookies read for it, in order. */
export type VendorIdsSettings = Readonly<Partial<Record<Vendor, readonly string[]>>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVendor(name: string): name is Vendor {
  return (VENDORS as readonly string[]).includes(name);
}

/**
 * The module's settings: an object keyed by vendor (`criteo`, `unifiedid`, `id5`, `uid2`), each `{}` for the default
 * cookies or `{ "cookies": [...] }` for others (1 to 5 cookie names, read in order). At least one vendor. Throws a
 * `TypeError` naming the setting on anything else, without the configured values.
 */
export function vendorIdsSettings(config: Readonly<Record<string, unknown>>): VendorIdsSettings {
  const settings: Partial<Record<Vendor, readonly string[]>> = {};
  for (const [name, entry] of Object.entries(config)) {
    if (!isVendor(name)) throw new TypeError('vendor-ids: unknown vendor');
    if (!isRecord(entry) || Object.keys(entry).some(key => !VENDOR_KEYS.has(key))) throw new TypeError(`vendor-ids: ${name} must be {} or { "cookies": [...] }`);
    const cookies = entry['cookies'];
    if (cookies === undefined) {
      settings[name] = VENDOR_SPECS[name].cookies;
      continue;
    }
    if (!Array.isArray(cookies) || cookies.length === 0 || cookies.length > MAX_COOKIES) throw new TypeError(`vendor-ids: ${name}.cookies must list 1 to ${String(MAX_COOKIES)} cookie names`);
    const names = (cookies as readonly unknown[]).map(cookie => {
      if (typeof cookie !== 'string' || !COOKIE_NAME.test(cookie)) throw new TypeError(`vendor-ids: ${name}.cookies has an invalid cookie name`);
      return cookie;
    });
    if (new Set(names).size !== names.length) throw new TypeError(`vendor-ids: ${name}.cookies repeats a cookie name`);
    settings[name] = Object.freeze(names);
  }
  if (Object.keys(settings).length === 0) throw new TypeError('vendor-ids: name at least one vendor');
  return Object.freeze(settings);
}

/**
 * Why no vendor ID may be returned for this request, or undefined if consent allows them (each vendor's own check,
 * {@link vendorDenial}, comes after): the SharedID's storage decision (opt-out, GPC, COPPA, a consent provider's
 * denial, the TC string, a `us_privacy` parameter's opt-out of sale), the `usprivacy` cookie's opt-out of sale when
 * there's no `us_privacy` parameter, a US opt-out in the GPP string (the `gpp` module's rules, whether or not that
 * module is in `SID_MODULES`), and a consent module's restriction (`ConsentContext.restricted`) of `vendors`, since
 * every ID returned is a vendor's, or of Purpose 1, which every vendor's ID needs.
 */
export function requestDenial(storage: StorageDecision, consent: ConsentContext, cookies: ReadonlyMap<string, string>): string | undefined {
  if (!storage.allowed) return storage.reason;
  if (consent.usPrivacy === undefined && cookies.get(US_PRIVACY_COOKIE)?.charAt(2).toUpperCase() === 'Y') return 'us-privacy';
  const gpp = gppSignal(consent.gppString, consent.gppSid);
  if (gpp?.consent === 'denied') return `gpp: ${gpp.reason}`;
  return consent.restricted?.vendors ?? consent.restricted?.purposes?.[1];
}

/**
 * Why one vendor's ID may not be returned, or undefined if it may. With a TC string, wherever the visitor is: a vendor
 * without a TCF vendor ID is denied; otherwise the core segment must give the vendor consent, consent for Purpose 1, and
 * consent or legitimate interest for at least one of Purposes 2 to 10. Where GDPR applies, a TC string is required.
 */
export function vendorDenial(vendor: Vendor, consent: ConsentContext): string | undefined {
  const { gvlid } = VENDOR_SPECS[vendor];
  if (consent.tcString === undefined) return consent.gdprApplies === true ? 'tcf: GDPR applies and there is no TC string' : undefined;
  if (gvlid === undefined) return 'tcf: not a TCF vendor';
  const { tcf } = consent;
  if (tcf === undefined) return 'tcf: unreadable TC string';
  if (!tcf.vendorConsent(gvlid)) return `tcf: no consent for vendor ${String(gvlid)}`;
  if (!tcf.purposeConsents.has(1)) return 'tcf: no vendor consent for purpose 1';
  if (!USE_PURPOSES.some(p => tcf.purposeConsents.has(p) || tcf.purposeLegitimateInterests.has(p))) {
    return 'tcf: no vendor consent or legitimate interest for any of purposes 2-10';
  }
  return undefined;
}

/** A cookie value as Prebid.js writes it (URL-encoded), decoded once; undefined when it isn't valid percent-encoding. */
function decoded(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}


/** An ID: matches {@link ID_PATTERN} and isn't `0`. */
function validId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '0' && ID_PATTERN.test(value) ? value : undefined;
}

/** A UID: the ID, and its `ext` when the vendor's EID has one. */
export interface Uid {
  readonly id: string;
  readonly ext?: Readonly<Record<string, unknown>>;
}

/**
 * What a vendor cookie holds: a UID; `OPT_OUT`, the vendor's opt-out (or another marker saying not to use the ID),
 * which rules the vendor out for the request whatever its other cookies hold; or undefined, no ID.
 */
export const OPT_OUT = 'optout' as const;
export type VendorCookie = Uid | typeof OPT_OUT | undefined;

const uid = (id: string | undefined): Uid | undefined => (id === undefined ? undefined : { id });

/** Criteo's ID: the cookie's value, or `criteoId` in a JSON object, as Prebid.js's `criteoIdSystem` reads it; `0` in either is an opt-out. */
function criteoId(text: string): VendorCookie {
  const object = cookieJsonObject(text);
  const value = object === undefined ? text : object['criteoId'];
  return value === '0' ? OPT_OUT : uid(validId(value));
}

/**
 * The Unified ID: `TDID` in the JSON object Prebid.js's `unifiedIdSystem` stores, or a bare TDID; a UUID. All zeros is
 * The Trade Desk's opt-out. Its EID has `ext.rtiPartner` `TDID`, as Prebid.js gives it.
 */
function unifiedId(text: string): VendorCookie {
  const object = cookieJsonObject(text);
  const tdid = object === undefined ? text : object['TDID'];
  if (tdid === TDID_OPT_OUT || tdid === '0') return OPT_OUT;
  if (typeof tdid !== 'string' || !UUID.test(tdid)) return undefined;
  return { id: tdid, ext: { rtiPartner: 'TDID' } };
}

/** The EID source of ID5's ID, as Prebid.js's ID5 module gives it. */
export const ID5_EID_SOURCE = 'id5-sync.com';
/** The most EIDs taken from an ID5 answer's `ids`. */
export const ID5_MAX_EIDS = 4;
const ID5_MAX_UIDS = 2;
const ID5_EID_SOURCE_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,98}[A-Za-z0-9])?$/;
const ID5_UID_PATTERN = /^[\x21-\x7E]{1,512}$/;

/** A copy of a plain JSON object of at most 512 characters, or undefined. */
function smallObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  const text = JSON.stringify(value);
  if (text.length > 512) return undefined;
  const copy: unknown = JSON.parse(text);
  return isRecord(copy) ? copy : undefined;
}

/** One EID from ID5's `ids`, checked and copied (at most two UIDs); undefined when it isn't usable. */
export function id5Eid(value: unknown): Eid | undefined {
  if (!isRecord(value) || typeof value['source'] !== 'string' || !ID5_EID_SOURCE_PATTERN.test(value['source']) || !Array.isArray(value['uids'])) return undefined;
  const uids: Eid['uids'][number][] = [];
  for (const uid of value['uids'] as readonly unknown[]) {
    if (uids.length === ID5_MAX_UIDS) break;
    if (!isRecord(uid)) continue;
    const { id, atype, ext } = uid;
    if (typeof id !== 'string' || !ID5_UID_PATTERN.test(id) || id === '0') continue;
    if (atype !== undefined && (typeof atype !== 'number' || !Number.isInteger(atype) || atype < 1 || atype > 3)) continue;
    const extCopy = ext === undefined ? undefined : smallObject(ext);
    if (ext !== undefined && extCopy === undefined) continue;
    uids.push({ id, atype: atype ?? 1, ...(extCopy === undefined ? {} : { ext: extCopy }) });
  }
  return uids.length === 0 ? undefined : { source: value['source'].toLowerCase(), uids };
}

/** `linkType` from an ID5 `ext`, when it is a whole number from 0 to 99. */
function id5LinkType(ext: unknown): number | undefined {
  const linkType = isRecord(ext) ? ext['linkType'] : undefined;
  return typeof linkType === 'number' && Number.isInteger(linkType) && linkType >= 0 && linkType < 100 ? linkType : undefined;
}

/**
 * The EIDs in an answer from ID5 (the parsed JSON of a fetch reply, or of the cookie Prebid.js's `id5IdSystem` stores
 * it in); `OPT_OUT` for ID5's opt-out (`universal_uid` `"0"` or `privacy.id5_consent: false`); undefined when it has
 * none. Complete EIDs come from `ids` (ID5's current format: at most four, two UIDs each); without them, the legacy
 * `universal_uid` becomes an `id5-sync.com` EID with `atype` 1 and `ext.linkType` when ID5 sends one, as Prebid.js's
 * ID5 module does. Shared with the `id5` vendor module.
 */
export function id5Eids(value: unknown): readonly Eid[] | typeof OPT_OUT | undefined {
  if (!isRecord(value)) return undefined;
  const universal = value['universal_uid'];
  const privacy = value['privacy'];
  if (universal === '0' || (isRecord(privacy) && privacy['id5_consent'] === false)) return OPT_OUT;
  const eids: Eid[] = [];
  const ids = value['ids'];
  if (isRecord(ids)) {
    for (const entry of Object.values(ids)) {
      if (eids.length === ID5_MAX_EIDS) break;
      const eid = isRecord(entry) ? id5Eid(entry['eid']) : undefined;
      if (eid !== undefined) eids.push(eid);
    }
  }
  if (eids.length === 0 && typeof universal === 'string' && ID5_UID_PATTERN.test(universal)) {
    const linkType = id5LinkType(value['ext']);
    eids.push({ source: ID5_EID_SOURCE, uids: [{ id: universal, atype: 1, ...(linkType === undefined ? {} : { ext: { linkType } }) }] });
  }
  return eids.length === 0 ? undefined : eids;
}

/** The first UID of `values`, unless one of them is `OPT_OUT`, which wins wherever it is. */
function firstUnlessOptOut(values: Iterable<VendorCookie>): VendorCookie {
  let found: Uid | undefined;
  for (const value of values) {
    if (value === OPT_OUT) return OPT_OUT;
    found ??= value;
  }
  return found;
}

/**
 * The ID5 ID in the JSON object Prebid.js's `id5IdSystem` stores: the object's own answer, else the first partner's
 * answer under `pbjs` (`{"pbjs":{"<partner>":{…}}}`, read with `reflect`'s `id5Answers`). An opt-out in any of them
 * is an opt-out.
 */
function id5Id(text: string): VendorCookie {
  const object = cookieJsonObject(text);
  return object === undefined ? undefined : firstUnlessOptOut(id5Answers(object).map(id5AnswerId));
}

/**
 * The ID5 ID in one ID5 answer, read with `id5Eids`: the first UID of `ids.id5id.eid` (ID5's current format), else the
 * legacy `universal_uid`, with `ext.linkType` when ID5 sent one. An opt-out for ID5's opt-out (`universal_uid` `"0"`,
 * `privacy.id5_consent` `false`, or an `ids.id5id` UID of `"0"`), and for a visitor in an A/B test's control group, to
 * whom Prebid.js doesn't expose the ID either.
 */
function id5AnswerId(object: Readonly<Record<string, unknown>>): VendorCookie {
  const abTesting = object['ab_testing'];
  if (isRecord(abTesting) && abTesting['result'] === 'control') return OPT_OUT;
  const ids = object['ids'];
  const id5Entry = isRecord(ids) ? ids['id5id'] : undefined;
  const eid = isRecord(id5Entry) ? id5Entry['eid'] : undefined;
  const uids = isRecord(eid) ? eid['uids'] : undefined;
  const first: unknown = Array.isArray(uids) ? uids[0] : undefined;
  if (isRecord(first) && first['id'] === '0') return OPT_OUT;
  // Only ids.id5id is the ID5 ID, as Prebid.js reads it; without a usable one, id5Eids falls back to universal_uid.
  const eids = id5Eids({ ...object, ids: isRecord(id5Entry) ? { id5id: id5Entry } : undefined });
  if (eids === OPT_OUT) return OPT_OUT;
  const found = eids?.[0]?.uids[0];
  const id = validId(found?.id);
  if (found === undefined || id === undefined) return undefined;
  const linkType = id5LinkType(found.ext);
  return linkType === undefined ? { id } : { id, ext: { linkType } };
}

/** A UID2 identity's advertising token, while `identity_expires` (milliseconds) is in the future; `OPT_OUT` for an opt-out. */
function uid2Identity(identity: unknown, now: number): VendorCookie {
  if (identity === OPT_OUT) return OPT_OUT;
  if (!isRecord(identity)) return undefined;
  const token = identity['advertising_token'];
  if (identity['status'] === OPT_OUT || token === OPT_OUT) return OPT_OUT;
  const expires = identity['identity_expires'];
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= now) return undefined;
  return uid(validId(token));
}

/**
 * The UID2 advertising token: from the object Prebid.js's `uid2IdSystem` stores (`latestToken`), or the identity the
 * UID2 SDK stores. `OPT_OUT` for `optout` anywhere the module or the SDK writes it; none for an expired token or one
 * with no expiry to check.
 */
function uid2Id(text: string, now: number): VendorCookie {
  if (text === OPT_OUT) return OPT_OUT;
  const object = cookieJsonObject(text);
  if (object === undefined) return undefined;
  if (object['status'] === OPT_OUT || object['identity'] === OPT_OUT) return OPT_OUT;
  if ('latestToken' in object) return uid2Identity(object['latestToken'], now);
  return uid2Identity(isRecord(object['identity']) ? object['identity'] : object, now);
}

/** What one vendor cookie's value holds: a UID, the vendor's opt-out (`OPT_OUT`; a value of `0` is one), or undefined. */
export function vendorUid(vendor: Vendor, raw: string, now: number): VendorCookie {
  const text = decoded(raw)?.trim();
  if (text === undefined || text === '') return undefined;
  if (text === '0') return OPT_OUT;
  switch (vendor) {
    case 'criteo': return criteoId(text);
    case 'unifiedid': return unifiedId(text);
    case 'id5': return id5Id(text);
    case 'uid2': return uid2Id(text, now);
  }
}

/**
 * A vendor's UID from its cookies, in order: the first with an ID, unless one of them holds the vendor's opt-out, which
 * leaves the vendor out whichever cookie it's in. Every copy of a cookie the header repeats (a host-only copy and a
 * domain copy, say) is read, so an opt-out in any copy counts.
 */
function vendorCookiesUid(vendor: Vendor, names: readonly string[], cookieHeader: string | null, now: number): Uid | undefined {
  const found = firstUnlessOptOut(names.flatMap(name => cookieValues(cookieHeader, name).map(raw => vendorUid(vendor, raw, now))));
  return found === OPT_OUT ? undefined : found;
}

function run({ config, consent, cookies, request, storage }: ModuleContext): ModuleResult | undefined {
  const settings = vendorIdsSettings(config);
  if (requestDenial(storage, consent, cookies) !== undefined) return undefined;
  const now = Date.now();
  const cookieHeader = request.headers.get('Cookie');
  const eids: Eid[] = [];
  for (const vendor of VENDORS) {
    const names = settings[vendor];
    if (names === undefined || vendorDenial(vendor, consent) !== undefined) continue;
    const found = vendorCookiesUid(vendor, names, cookieHeader, now);
    if (found === undefined) continue;
    const { source, atype } = VENDOR_SPECS[vendor];
    eids.push({ source, uids: [{ id: found.id, atype, ...(found.ext === undefined ? {} : { ext: found.ext }) }] });
  }
  return eids.length === 0 ? undefined : { eids };
}

/**
 * The `vendor-ids` module: IDs vendors already keep in first-party cookies, as EIDs. Opt-in at build time. No `gvlid`
 * of its own: it checks each vendor's TCF consent itself (`vendorDenial`).
 */
export const vendorIdsModule: EdgeModule = defineModule({
  name: 'vendor-ids',
  run
});
