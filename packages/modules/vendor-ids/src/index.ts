import { defineModule, type ConsentContext, type EdgeModule, type Eid, type ModuleContext, type ModuleResult, type StorageDecision } from '@sharedid-edge/core';
import { gppSignal } from '@sharedid-edge/module-gpp';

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
 * uses); ID5's `id5IdSystem` (`id5id`); UID2's `uid2IdSystem` with `storage: 'cookie'` (`__uid2_advertising_token`) and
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
 * denial, the TC string), a `us_privacy` opt-out of sale (the parameter, else the `usprivacy` cookie), and a US opt-out
 * in the GPP string (the `gpp` module's rules, whether or not that module is in `SID_MODULES`).
 */
export function requestDenial(storage: StorageDecision, consent: ConsentContext, cookies: ReadonlyMap<string, string>): string | undefined {
  if (!storage.allowed) return storage.reason;
  const usPrivacy = consent.usPrivacy ?? cookies.get(US_PRIVACY_COOKIE);
  if (usPrivacy?.charAt(2).toUpperCase() === 'Y') return 'us-privacy';
  const gpp = gppSignal(consent.gppString, consent.gppSid);
  if (gpp?.consent === 'denied') return `gpp: ${gpp.reason}`;
  return undefined;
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

/** The JSON object in `text`, or undefined. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function validId(value: unknown): string | undefined {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
}

/** A UID: the ID, and its `ext` when the vendor's EID has one. */
interface Uid {
  readonly id: string;
  readonly ext?: Readonly<Record<string, unknown>>;
}

/** Criteo's ID: the cookie's value, or `criteoId` in a JSON object, as Prebid.js's `criteoIdSystem` reads it. */
function criteoId(text: string): Uid | undefined {
  const object = jsonObject(text);
  const id = validId(object === undefined ? text : object['criteoId']);
  return id === undefined ? undefined : { id };
}

/**
 * The Unified ID: `TDID` in the JSON object Prebid.js's `unifiedIdSystem` stores, or a bare TDID; a UUID, and not all
 * zeros (The Trade Desk's opt-out). Its EID has `ext.rtiPartner` `TDID`, as Prebid.js gives it.
 */
function unifiedId(text: string): Uid | undefined {
  const object = jsonObject(text);
  const tdid = object === undefined ? text : object['TDID'];
  if (typeof tdid !== 'string' || !UUID.test(tdid) || tdid === TDID_OPT_OUT) return undefined;
  return { id: tdid, ext: { rtiPartner: 'TDID' } };
}

/**
 * The ID5 ID: `universal_uid` in the JSON object Prebid.js's `id5IdSystem` stores. None for ID5's opt-out
 * (`universal_uid` `"0"`, or `privacy.id5_consent` `false`), for a cookie that is just `0`, or for a visitor in an A/B
 * test's control group, to whom Prebid.js doesn't expose the ID either. `ext.linkType` is kept when ID5 sent one.
 */
function id5Id(text: string): Uid | undefined {
  const object = jsonObject(text);
  if (object === undefined) return undefined;
  const { universal_uid: universal, privacy, ext, ab_testing: abTesting } = object;
  if (universal === '0' || (isRecord(privacy) && privacy['id5_consent'] === false)) return undefined;
  if (isRecord(abTesting) && abTesting['result'] === 'control') return undefined;
  const id = validId(universal);
  if (id === undefined) return undefined;
  const linkType = isRecord(ext) ? ext['linkType'] : undefined;
  return typeof linkType === 'number' && Number.isInteger(linkType) && linkType >= 0 && linkType < 100 ? { id, ext: { linkType } } : { id };
}

/** The advertising token of a UID2 identity, when it hasn't expired (`identity_expires`, in milliseconds); none for an opt-out. */
function uid2Token(identity: unknown, now: number): string | undefined {
  if (!isRecord(identity) || identity['status'] === 'optout') return undefined;
  const expires = identity['identity_expires'];
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= now) return undefined;
  const token = identity['advertising_token'];
  return token === 'optout' ? undefined : validId(token);
}

/**
 * The UID2 advertising token: from the object Prebid.js's `uid2IdSystem` stores (`latestToken`), or the identity the
 * UID2 SDK stores. None for an opt-out (`optout` anywhere the module or the SDK writes it), an expired token, or a
 * token with no expiry to check.
 */
function uid2Id(text: string, now: number): Uid | undefined {
  const object = jsonObject(text);
  if (object === undefined || object['status'] === 'optout' || object['identity'] === 'optout') return undefined;
  if ('latestToken' in object) {
    if (object['latestToken'] === 'optout') return undefined;
    const token = uid2Token(object['latestToken'], now);
    return token === undefined ? undefined : { id: token };
  }
  const token = uid2Token(isRecord(object['identity']) ? object['identity'] : object, now);
  return token === undefined ? undefined : { id: token };
}

/** The ID in one vendor cookie's value, or undefined when it holds none (or the vendor's opt-out). */
export function vendorUid(vendor: Vendor, raw: string, now: number): Uid | undefined {
  const text = decoded(raw)?.trim();
  if (text === undefined || text === '' || text === '0') return undefined;
  switch (vendor) {
    case 'criteo': return criteoId(text);
    case 'unifiedid': return unifiedId(text);
    case 'id5': return id5Id(text);
    case 'uid2': return uid2Id(text, now);
  }
}

function run({ config, consent, cookies, storage }: ModuleContext): ModuleResult | undefined {
  const settings = vendorIdsSettings(config);
  if (requestDenial(storage, consent, cookies) !== undefined) return undefined;
  const now = Date.now();
  const eids: Eid[] = [];
  for (const vendor of VENDORS) {
    const names = settings[vendor];
    if (names === undefined || vendorDenial(vendor, consent) !== undefined) continue;
    for (const name of names) {
      const raw = cookies.get(name);
      const uid = raw === undefined ? undefined : vendorUid(vendor, raw, now);
      if (uid === undefined) continue;
      const { source, atype } = VENDOR_SPECS[vendor];
      eids.push({ source, uids: [{ id: uid.id, atype, ...(uid.ext === undefined ? {} : { ext: uid.ext }) }] });
      break;
    }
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
