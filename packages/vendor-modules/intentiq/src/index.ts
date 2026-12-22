import { defineModule, type ConsentContext, type EdgeModule, type Eid, type ModuleContext, type ModuleCookie, type ModuleResult } from '@sharedid-edge/core';
import { gppSignal } from '@sharedid-edge/module-gpp';
import { routableClientAddress } from '@sharedid-edge/module-ip';

/**
 * IntentIQ's IDs, fetched server-to-server: the worker asks IntentIQ's API (`ProfilesEngineServlet`, the Bid Enhancement
 * endpoint IntentIQ's Prebid Server module calls) for the visitor's IDs, with the deployment's own IntentIQ partner
 * token, the client IP, the user agent, the site and the SharedID as a first-party ID (`pcid`), and returns the EIDs
 * IntentIQ answers with in `/v1`. The answer is cached in an `HttpOnly` first-party cookie for IntentIQ's TTL, capped by
 * `cacheSeconds`. Written from public sources (IntentIQ's Prebid Server module in prebid/prebid-server-java#4548, and
 * Prebid.js's `intentIqIdSystem`); not by IntentIQ.
 */

/** IntentIQ's IAB Global Vendor List ID. */
export const IIQ_GVLID = 1323;
/** IntentIQ's regions, and the API host of each: `us` (the default), `eu` (IntentIQ's GDPR host) and `apac`. */
export const IIQ_REGION_HOSTS: Readonly<Record<IntentiqRegion, string>> = Object.freeze({
  us: 'be-api-s2s.intentiq.com',
  eu: 'be-api-s2s-gdpr.intentiq.com',
  apac: 'be-api-s2s-apac.intentiq.com'
});
/** The hosts the module may send requests to: the three regional hosts. */
export const IIQ_HOSTS: readonly string[] = Object.freeze(Object.values(IIQ_REGION_HOSTS));
/** The endpoint's path on each host. */
export const IIQ_PATH = '/profiles_engine/ProfilesEngineServlet';
/** IntentIQ's own EID source; its first UID goes back as `iiquid`. */
export const IIQ_EID_SOURCE = 'intentiq.com';
/** The default time limit for the request to IntentIQ, in milliseconds. */
export const IIQ_DEFAULT_TIMEOUT_MS = 300;
/** The default, and the longest, time an answer is used: 12 hours (IntentIQ's Prebid Server module's default TTL). */
export const IIQ_DEFAULT_CACHE_SECONDS: number = 12 * 3600;
export const IIQ_MAX_CACHE_SECONDS = 86_400;
const MIN_CACHE_SECONDS = 300;
/** How long an answer without IDs is kept when IntentIQ gives no TTL (the Prebid Server module's negative TTL). */
export const IIQ_EMPTY_SECONDS = 120;
/** After IntentIQ answers with an error or something unusable, how long until the module asks again: 10 minutes. */
export const IIQ_RETRY_SECONDS = 600;
/** The shortest TTL taken from IntentIQ's `cttl`. */
const MIN_TTL_SECONDS = 60;
/** How long the cookie keeps the EIDs after they expire, only to send IntentIQ's own ID back as `iiquid`: 7 days. */
export const IIQ_KEEP_SECONDS: number = 7 * 86_400;
/** The cache cookie's name. */
export const IIQ_COOKIE = 'sid_intentiq';
/** The longest cache cookie value written. */
export const IIQ_MAX_COOKIE_VALUE = 3072;
const MAX_REPLY_LENGTH = 65_536;
const MAX_EIDS = 8;
const MAX_UIDS = 3;
/** Purposes 2 to 10: at least one needs consent or legitimate interest for IntentIQ (core segment), as in vendor mode. */
const USE_PURPOSES: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10];
/** Sources IntentIQ may echo that SharedID Edge already returns itself. */
const OWN_SOURCES: ReadonlySet<string> = new Set(['pubcid.org', 'sharedid.org']);

const SETTINGS = new Set(['region', 'timeoutMs', 'domain', 'idtype', 'cacheSeconds']);
const DOMAIN = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PRINTABLE = /^[\x20-\x7E]+$/;
const TOKEN = /^[\x21-\x7E]{1,128}$/;
const SOURCE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,98}[A-Za-z0-9])?$/;
const UID = /^[\x21-\x7E]{1,512}$/;

/** IntentIQ's regions. */
export type IntentiqRegion = 'us' | 'eu' | 'apac';

/** The module's settings, parsed by `intentiqModuleConfig`. */
export interface IntentiqSettings {
  readonly region: IntentiqRegion;
  /** `https://<the region's host>/profiles_engine/ProfilesEngineServlet`. */
  readonly endpoint: string;
  readonly timeoutMs: number;
  /** The cache cookie's domain (`auto`, or a domain); `SID_COOKIE_DOMAIN` when undefined. */
  readonly domain: string | undefined;
  /** The `idtype` sent with the SharedID as `pcid`: `0` (the default) or `3`. */
  readonly idtype: 0 | 3;
  /** The longest an answer is used, in seconds. */
  readonly cacheSeconds: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The module's settings (its `SID_MODULE_CONFIG` entry), checked. Throws a `TypeError` naming the setting on anything
 * invalid, an unknown setting included (a typo shouldn't send data somewhere unexpected), so the module reports `error`.
 * There's no setting for a host: `region` picks one of IntentIQ's three.
 */
export function intentiqModuleConfig(config: Readonly<Record<string, unknown>>): IntentiqSettings {
  for (const key of Object.keys(config)) if (!SETTINGS.has(key)) throw new TypeError(`intentiq: unknown setting "${key}"`);
  const { region, timeoutMs, domain, idtype, cacheSeconds } = config;
  if (region !== undefined && region !== 'us' && region !== 'eu' && region !== 'apac') throw new TypeError('intentiq: "region" must be "us", "eu" or "apac"');
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 5000)) {
    throw new TypeError('intentiq: "timeoutMs" must be a whole number of milliseconds from 10 to 5000');
  }
  if (domain !== undefined && domain !== 'auto' && (typeof domain !== 'string' || !DOMAIN.test(domain))) {
    throw new TypeError('intentiq: "domain" must be a domain like example.com, or auto');
  }
  if (idtype !== undefined && idtype !== 0 && idtype !== 3) throw new TypeError('intentiq: "idtype" must be 0 or 3');
  if (cacheSeconds !== undefined && (typeof cacheSeconds !== 'number' || !Number.isInteger(cacheSeconds) || cacheSeconds < MIN_CACHE_SECONDS || cacheSeconds > IIQ_MAX_CACHE_SECONDS)) {
    throw new TypeError(`intentiq: "cacheSeconds" must be a whole number of seconds from ${String(MIN_CACHE_SECONDS)} to ${String(IIQ_MAX_CACHE_SECONDS)}`);
  }
  const chosen = region ?? 'us';
  return {
    region: chosen,
    endpoint: `https://${IIQ_REGION_HOSTS[chosen]}${IIQ_PATH}`,
    timeoutMs: timeoutMs ?? IIQ_DEFAULT_TIMEOUT_MS,
    domain,
    idtype: idtype ?? 0,
    cacheSeconds: cacheSeconds ?? IIQ_DEFAULT_CACHE_SECONDS
  };
}

/**
 * The partner token from the module's `SID_MODULE_SECRETS` entry (`partner`), checked. Throws a `TypeError` that
 * doesn't include the value when it's missing or invalid, so the module reports `error`.
 */
export function intentiqPartner(secrets: Readonly<Record<string, string>>): string {
  const partner = secrets['partner'];
  if (partner === undefined || !TOKEN.test(partner)) {
    throw new TypeError('intentiq: SID_MODULE_SECRETS.intentiq.partner must be your IntentIQ partner token (1 to 128 printable characters, no spaces)');
  }
  return partner;
}

/** One EID from IntentIQ's `data.eids`, checked and copied; undefined when it isn't usable. */
function eidFrom(value: unknown): Eid | undefined {
  if (!isRecord(value) || typeof value['source'] !== 'string' || !SOURCE.test(value['source']) || !Array.isArray(value['uids'])) return undefined;
  const source = value['source'].toLowerCase();
  if (OWN_SOURCES.has(source)) return undefined;
  const uids: Eid['uids'][number][] = [];
  for (const uid of value['uids'] as readonly unknown[]) {
    if (uids.length === MAX_UIDS) break;
    if (!isRecord(uid)) continue;
    const { id, atype, ext } = uid;
    if (typeof id !== 'string' || !UID.test(id)) continue;
    if (atype !== undefined && (typeof atype !== 'number' || !Number.isInteger(atype) || atype < 1 || atype > 3)) continue;
    const extCopy = ext === undefined ? undefined : smallObject(ext);
    if (ext !== undefined && extCopy === undefined) continue;
    uids.push({ id, atype: atype ?? 1, ...(extCopy === undefined ? {} : { ext: extCopy }) });
  }
  return uids.length === 0 ? undefined : { source, uids };
}

/** A copy of a plain JSON object of at most 512 characters, or undefined. */
function smallObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  const text = JSON.stringify(value);
  if (text.length > 512) return undefined;
  const copy: unknown = JSON.parse(text);
  return isRecord(copy) ? copy : undefined;
}

/** Usable EIDs from a list, at most 8, `intentiq.com` first. */
function eidsFrom(list: readonly unknown[]): Eid[] {
  const eids = list.map(eidFrom).filter(eid => eid !== undefined).slice(0, MAX_EIDS);
  return [...eids.filter(eid => eid.source === IIQ_EID_SOURCE), ...eids.filter(eid => eid.source !== IIQ_EID_SOURCE)];
}

/** What IntentIQ answered: EIDs, none, or its opt-out; with the TTL it gave (`cttl`), in seconds, when it gave one. */
export type IntentiqReply =
  | { readonly kind: 'id'; readonly eids: readonly Eid[]; readonly ttlSeconds: number | undefined }
  | { readonly kind: 'none'; readonly ttlSeconds: number | undefined }
  | { readonly kind: 'optout'; readonly ttlSeconds: number | undefined };

/**
 * An answer from IntentIQ (the parsed JSON), or undefined when it isn't one. `isOptedOut: true` is IntentIQ's opt-out.
 * The EIDs are `data.eids` (IntentIQ sends `data` as `""` when it has none). `cttl` is IntentIQ's TTL in milliseconds,
 * as Prebid.js's IntentIQ module and its Prebid Server module read it; it's returned in seconds, at least 60, and
 * capped by `cacheSeconds` later.
 */
export function parseIntentiqReply(value: unknown): IntentiqReply | undefined {
  if (!isRecord(value)) return undefined;
  const cttl = value['cttl'];
  const ttlSeconds = typeof cttl === 'number' && Number.isFinite(cttl) && cttl > 0 ? Math.max(MIN_TTL_SECONDS, Math.floor(cttl / 1000)) : undefined;
  if (value['isOptedOut'] === true) return { kind: 'optout', ttlSeconds };
  const data = value['data'];
  const list = isRecord(data) && Array.isArray(data['eids']) ? data['eids'] as readonly unknown[] : [];
  const eids = eidsFrom(list);
  return eids.length === 0 ? { kind: 'none', ttlSeconds } : { kind: 'id', eids, ttlSeconds };
}

/** What the cache cookie holds. `r` is Unix seconds. */
export interface IntentiqCache {
  /** When to ask IntentIQ again; the EIDs are returned only before it. */
  readonly r: number;
  /** IntentIQ's last answer: EIDs (`id`), none (`none`), its opt-out (`optout`), or an error (`error`). */
  readonly k: 'id' | 'none' | 'optout' | 'error';
  /** The EIDs: for `id`, IntentIQ's answer; for `error`, the previous answer's, kept only for `iiquid`. */
  readonly e?: readonly Eid[];
}

const KINDS: ReadonlySet<unknown> = new Set(['id', 'none', 'optout', 'error']);

/** The cache cookie's value: the cache's JSON, percent-encoded. */
export function cacheCookieValue(cache: IntentiqCache): string {
  return encodeURIComponent(JSON.stringify(cache));
}

/**
 * The cache in a cookie, checked like an answer from IntentIQ (the browser can change it), or undefined when it isn't
 * valid, is further ahead than the module ever writes (`cacheSeconds`, or the 10-minute back-off when that's longer,
 * plus a minute), or expired 7 days or more ago.
 */
export function readCache(value: string, now: number, cacheSeconds: number = IIQ_MAX_CACHE_SECONDS): IntentiqCache | undefined {
  if (value.length > IIQ_MAX_COOKIE_VALUE) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(value));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { r, k, e } = parsed;
  if (typeof r !== 'number' || !Number.isInteger(r) || r > now + Math.max(cacheSeconds, IIQ_RETRY_SECONDS) + 60 || now - r >= IIQ_KEEP_SECONDS || !KINDS.has(k)) return undefined;
  const kind = k as IntentiqCache['k'];
  const eids = (kind === 'id' || kind === 'error') && Array.isArray(e) ? eidsFrom(e as readonly unknown[]) : [];
  if (kind === 'id' && eids.length === 0) return undefined;
  return { r, k: kind, ...(eids.length === 0 ? {} : { e: eids }) };
}

/**
 * Why the module mustn't ask IntentIQ or keep an IntentIQ ID for this request, or undefined if it may. Where GDPR
 * applies, core has already checked IntentIQ's TCF vendor consent and Purpose 1 (the module's `gvlid` and `purposes`).
 * Here: the SharedID's storage decision (opt-out, GPC, COPPA, a consent provider's denial, the TC string); a
 * `us_privacy` opt-out of sale; a US opt-out in the GPP string (the `gpp` module's rules, whether or not that module is
 * in `SID_MODULES`); GDPR without a TC string (IntentIQ refuses those); and, for any TC string wherever the visitor is,
 * a readable string with IntentIQ's vendor consent, consent for Purpose 1 and consent or legitimate interest for at least
 * one of Purposes 2 to 10 (the core segment, as in vendor mode).
 */
export function intentiqDenial(context: Pick<ModuleContext, 'storage' | 'consent'>): string | undefined {
  const { storage, consent } = context;
  if (!storage.allowed) return storage.reason;
  if (consent.usPrivacy?.charAt(2).toUpperCase() === 'Y') return 'us-privacy';
  const gpp = gppSignal(consent.gppString, consent.gppSid);
  if (gpp?.consent === 'denied') return `gpp: ${gpp.reason}`;
  const { tcf } = consent;
  if (consent.tcString === undefined) return consent.gdprApplies === true ? 'gdpr: no TC string' : undefined;
  if (tcf === undefined) return 'tcf: unreadable TC string';
  if (!tcf.vendorConsent(IIQ_GVLID)) return `tcf: no consent for vendor ${String(IIQ_GVLID)}`;
  if (!tcf.purposeConsents.has(1)) return 'tcf: no vendor consent for purpose 1';
  if (!USE_PURPOSES.some(p => tcf.purposeConsents.has(p) || tcf.purposeLegitimateInterests.has(p))) {
    return 'tcf: no vendor consent or legitimate interest for any of purposes 2-10';
  }
  return undefined;
}

/** What goes into a request to IntentIQ besides the settings. */
export interface IntentiqRequestInput {
  readonly partner: string;
  readonly address: { readonly ip: string } | { readonly ipv6: string };
  readonly ua: string;
  /** The site's host name, sent as `ref`. */
  readonly ref: string;
  readonly consent: ConsentContext;
  /** The SharedID, sent as `pcid` with the `idtype` setting. */
  readonly sharedId: string | undefined;
  /** IntentIQ's own ID from the cache, sent as `iiquid`. */
  readonly iiquid: string | undefined;
}

/**
 * The request to IntentIQ: the URL (the region's endpoint, with `at`, `mi`, `dpi`, `pt`, `dpn`, `srvrReq`, the client
 * address as `ip` or `ipv6`, `uas`, `ref`, `pcid` and `idtype`, `iiquid`, and the consent fields `gdpr`, `us_privacy`,
 * `gpp` and `gpp_sid`) and its headers (`gdpr-consent`, the TC string).
 */
export function intentiqRequest(settings: IntentiqSettings, input: IntentiqRequestInput): { readonly url: string; readonly headers: Headers } {
  const { consent } = input;
  const params: [string, string | undefined][] = [
    // The constants IntentIQ's Prebid Server module sends with every resolution request, and the partner token.
    ['at', '39'],
    ['mi', '10'],
    ['dpi', input.partner],
    ['pt', '17'],
    ['dpn', '1'],
    ['srvrReq', 'true'],
    'ip' in input.address ? ['ip', input.address.ip] : ['ipv6', input.address.ipv6],
    ['uas', input.ua],
    ['ref', input.ref],
    ...(input.sharedId === undefined ? [] : [['pcid', input.sharedId], ['idtype', String(settings.idtype)]] satisfies [string, string][]),
    ['iiquid', input.iiquid],
    ['gdpr', consent.gdprApplies === undefined ? undefined : consent.gdprApplies ? '1' : '0'],
    ['us_privacy', consent.usPrivacy],
    ['gpp', consent.gppString],
    ['gpp_sid', consent.gppSid === undefined || consent.gppSid.length === 0 ? undefined : consent.gppSid.join(',')]
  ];
  const query = params.flatMap(([name, value]) => (value === undefined || value === '' ? [] : [`${name}=${encodeURIComponent(value)}`])).join('&');
  const headers = new Headers();
  if (consent.tcString !== undefined) headers.set('gdpr-consent', consent.tcString);
  return { url: `${settings.endpoint}?${query}`, headers };
}

function cacheCookie(settings: IntentiqSettings, value: string, maxAgeSeconds: number): ModuleCookie {
  return {
    name: IIQ_COOKIE,
    value,
    maxAgeSeconds,
    httpOnly: true,
    ...(settings.domain === undefined ? {} : { domain: settings.domain === 'auto' ? 'auto' : `.${settings.domain}` })
  };
}

/**
 * The cookie that stores `cache` until `r`, and for 7 days more when it has EIDs (for `iiquid`). While it's too large,
 * the last EID is left out; with none left, an `id` cache isn't stored at all (undefined) and the next request asks again.
 */
function storeCache(settings: IntentiqSettings, cache: IntentiqCache, now: number): ModuleCookie | undefined {
  let eids = cache.e ?? [];
  for (;;) {
    const value = cacheCookieValue({ r: cache.r, k: cache.k, ...(eids.length === 0 ? {} : { e: eids }) });
    if (value.length <= IIQ_MAX_COOKIE_VALUE) {
      if (cache.k === 'id' && eids.length === 0) return undefined;
      return cacheCookie(settings, value, Math.max(1, cache.r - now + (eids.length === 0 ? 0 : IIQ_KEEP_SECONDS)));
    }
    eids = eids.slice(0, -1);
  }
}

function parseReplyText(text: string): IntentiqReply | undefined {
  try {
    return parseIntentiqReply(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** IntentIQ's own ID in a cache, for `iiquid`. */
function iiquidOf(cache: IntentiqCache | undefined): string | undefined {
  return cache?.e?.find(eid => eid.source === IIQ_EID_SOURCE)?.uids[0]?.id;
}

/** The cache cookie's deletion. */
function cacheDeletion(config: Readonly<Record<string, unknown>>): ModuleCookie[] {
  return [cacheCookie(intentiqModuleConfig(config), '', 0)];
}

const withCookie = (result: ModuleResult, cookie: ModuleCookie | undefined): ModuleResult => (cookie === undefined ? result : { ...result, cookies: [cookie] });

async function run(context: ModuleContext): Promise<ModuleResult | undefined> {
  const settings = intentiqModuleConfig(context.config);
  const raw = context.cookies.get(IIQ_COOKIE);
  // After a withdrawal (the revocation marker), the cache is from before it: never used, not even for iiquid, and
  // deleted ahead of a fresh answer (on every domain it could be on, with "domain": "auto").
  if (context.storage.allowed && context.storage.revoked === true && raw !== undefined) {
    const result = await answer(context, settings, undefined);
    return { ...result, cookies: [cacheCookie(settings, '', 0), ...result?.cookies ?? []] };
  }
  return answer(context, settings, raw);
}

/** The module's result with `raw`, the cache cookie's value, if any. */
async function answer(context: ModuleContext, settings: IntentiqSettings, raw: string | undefined): Promise<ModuleResult | undefined> {
  const { consent } = context;
  // Opt-out, GPC, COPPA, denied consent, a US opt-out, GDPR without a TC string: no request, no ID, and the cache is
  // deleted, before anything else can fail (a missing partner token, say), so a denial always deletes it.
  if (intentiqDenial(context) !== undefined) return raw === undefined ? undefined : { cookies: [cacheCookie(settings, '', 0)] };
  const partner = intentiqPartner(context.secrets);

  const now = Math.floor(Date.now() / 1000);
  const cache = raw === undefined ? undefined : readCache(raw, now, settings.cacheSeconds);
  if (cache !== undefined && now < cache.r) return cache.k === 'id' && cache.e !== undefined ? { eids: cache.e } : undefined;

  // Due a refresh. Expired EIDs are never returned; IntentIQ's own ID in them goes back as iiquid.
  const { fetch } = context;
  const address = routableClientAddress(context.platform, consent);
  const ua = context.request.headers.get('User-Agent')?.trim() ?? '';
  if (fetch === undefined || address === undefined || ua === '' || ua.length > 1024 || !PRINTABLE.test(ua)) return undefined;

  const { url, headers } = intentiqRequest(settings, {
    partner,
    address,
    ua,
    ref: context.url.hostname,
    consent,
    sharedId: context.sharedId,
    iiquid: iiquidOf(cache)
  });
  let text: string;
  try {
    const response = await fetch(url, { method: 'GET', headers, timeoutMs: settings.timeoutMs });
    text = response.ok ? await response.text() : '';
  } catch {
    // Timed out, or the network failed: nothing this time, and the next request asks again. Nothing is reported.
    return undefined;
  }
  const reply = text === '' || text.length > MAX_REPLY_LENGTH ? undefined : parseReplyText(text);
  if (reply === undefined) {
    // An error status, or an answer that isn't one: ask again in 10 minutes, keeping the old EIDs only for iiquid.
    const retry: IntentiqCache = { r: now + IIQ_RETRY_SECONDS, k: 'error', ...(cache?.e === undefined ? {} : { e: cache.e }) };
    return withCookie({}, storeCache(settings, retry, now));
  }
  const ttl = Math.min(reply.ttlSeconds ?? (reply.kind === 'none' ? IIQ_EMPTY_SECONDS : settings.cacheSeconds), settings.cacheSeconds);
  if (reply.kind !== 'id') return withCookie({}, storeCache(settings, { r: now + ttl, k: reply.kind }, now));
  return withCookie({ eids: reply.eids }, storeCache(settings, { r: now + ttl, k: 'id', e: reply.eids }, now));
}

/**
 * The `intentiq` module: IntentIQ's IDs, fetched from IntentIQ server-to-server. Off until listed in `SID_MODULES`, and
 * needs the deployment's IntentIQ partner token (`SID_MODULE_SECRETS.intentiq.partner`). It acts for IntentIQ (`gvlid`
 * 1323, Purpose 1), sends requests only to `IIQ_HOSTS` through core, and caches the answer in the `HttpOnly`
 * `sid_intentiq` cookie.
 */
export const intentiqModule: EdgeModule = defineModule({
  name: 'intentiq',
  gvlid: IIQ_GVLID,
  purposes: [1],
  // Also on /sync, so the cache is refreshed on page views (only its cookie is used there).
  routes: ['v1', 'sync'],
  fetching: { hosts: IIQ_HOSTS },
  run,
  // An opt-out at /optout deletes the cache straight away; so does core when consent skips the module, and, with the
  // revocation marker, on a request it doesn't run on or fails.
  optOutCookies: cacheDeletion,
  revokedCookies: cacheDeletion
});
