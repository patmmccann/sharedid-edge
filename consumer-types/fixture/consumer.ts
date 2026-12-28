// A strict consumer of @sharedid-edge/core's public API, as a platform adapter or module author would write it.
// Type-checked against the packed package by scripts/consumer-types.mjs.
import {
  storageDecision,
  consentRestrictions,
  consentSignal,
  ModuleRegistry,
  readConsent,
  storageDecisionWith,
  type ConsentHookContext,
  type ConsentRestrictions,
  type ConsentSignal,
  type RestrictionReason,
  booleanFromEnv,
  cachedByEnv,
  clientIpFromHeader,
  DEFAULT_UPSTREAM_AUTH_HEADER,
  DEFAULT_UPSTREAM_HOST_HEADER,
  forwardedPlatformInfo,
  parseForwardedHost,
  refuseTrustedUpstream,
  trustedUpstreamFromEnv,
  utf8Header,
  withTrustedUpstream,
  type ForwardedHeaders,
  type TrustedUpstream,
  type TrustedUpstreamOptions,
  createHandler,
  MAX_COOKIE_BYTES,
  MAX_URL_BYTES,
  type RateLimiter,
  type RateLimitRequest,
  defineModule,
  moduleFetchLimitMs,
  type ModuleFetch,
  type ModuleFetchInit,
  type ModuleFetching,
  EU_COUNTRY_CODES,
  GDPR_COUNTRY_CODES,
  gdprFromLocation,
  handlerOrMisconfigured,
  hasDotSegment,
  headerValue,
  isHeaderName,
  locationInfo,
  locationWithEU,
  logRequestFailure,
  parseHeaderMap,
  parseIp,
  parseViewerAddress,
  type ParsedIp,
  mergeTraffic,
  preciseLocationDenial,
  publicOriginFromEnv,
  resolveConfig,
  cookieValues,
  configForHost,
  hostKey,
  hostOverrides,
  resolveHosts,
  SETTING_NAMES,
  settingsFromEnv,
  type EnvSettings,
  type ResolveConfigOptions,
  REVOKED_COOKIE,
  skipsBot,
  splitHeaders,
  withPublicOrigin,
  type BotKind,
  type EdgeModule,
  type EncryptedIp,
  type LocationSource,
  type ModuleContext,
  type ModuleResult,
  type ModuleReport,
  type ModuleRoute,
  type PayloadV1,
  type PlatformInfo,
  type PlatformLocation,
  type PreciseLocationDenial,
  type SharedIdEdgeConfig,
  type SharedIdEdgeHandler,
  type SplitHeaders,
  type StorageDecision,
  type TrafficReport,
  type TrafficSignal,
  type UserDataDenial,
  userDataDenial
} from '@sharedid-edge/core';

export const staleResult: ModuleResult = { stale: true };
export const staleReport: ModuleReport = { ms: 0, status: 'empty', stale: true };
// The client IP encrypted per recipient (Google Publisher Tag, Prebid Server hosts by name), outside ortb2.
const eip: EncryptedIp = { google: { value: 'A'.repeat(76), kid: 'k1' }, pbs: { 'pbs.example.com': { value: 'B'.repeat(76), stale: true } } };
export const eipResult: ModuleResult = { eip };
export const pbsValue = (body: PayloadV1, host: string): string | undefined => body.eip?.pbs?.[host]?.value;

const geo: EdgeModule = defineModule({
  name: 'geo',
  purposes: [1],
  run(context: ModuleContext): ModuleResult | undefined {
    const country: string | undefined = context.platform.country;
    const storage: StorageDecision = context.storage;
    if (!storage.allowed) {
      const reason: string = storage.reason;
      if (reason === '') return undefined;
    } else {
      const revoked: true | undefined = storage.revoked;
      if (revoked === true && context.cookies.has(REVOKED_COOKIE)) return undefined;
    }
    const denial: PreciseLocationDenial | undefined = preciseLocationDenial(context.consent);
    const userData: UserDataDenial | undefined = userDataDenial(context.consent);
    if (userData !== undefined && denial === undefined) return undefined;
    const lat: number | undefined = denial === undefined ? context.platform.latitude : undefined;
    return country === undefined ? undefined : { ortb2: { device: { geo: { country, ...(lat === undefined ? {} : { lat }) } } } };
  }
});

// An adapter checking its CDN's location data.
const source: LocationSource = { country: 'US', latitude: '30.2713', longitude: -97.7426, timezone: 'America/Chicago' };
const location: PlatformLocation = locationInfo(source);
export const located: PlatformInfo = {
  clientIp: '203.0.113.1',
  ...location,
  ...(location.country === undefined ? {} : { isEU: EU_COUNTRY_CODES.has(location.country) })
};
// GDPR applies by country (EU, EEA, UK, Turkey) or the EU flag; EU membership alone is isEU.
export const gdprByCountry: boolean = GDPR_COUNTRY_CODES.has('GB');
export const gdprHere: boolean | undefined = gdprFromLocation(located);

// A module that only maintains a cookie, so it also runs on Prebid.js's pixelUrl calls (/sync).
const routes: readonly ModuleRoute[] = ['v1', 'sync'];
const keeper: EdgeModule = defineModule({
  name: 'keeper',
  routes,
  run: context => (context.storage.allowed ? { cookies: [{ name: 'kept', value: '1', maxAgeSeconds: 86_400, httpOnly: true }] } : undefined)
});

const config: SharedIdEdgeConfig = resolveConfig({ SID_MODULES: 'geo,keeper', SID_SYNC_MODULES: 'keeper' });
// A deployment requires SID_COOKIE_DOMAIN; host-only is an explicit value.
const deployment: ResolveConfigOptions = { requireCookieDomain: true };
const deployed: SharedIdEdgeConfig = resolveConfig({ SID_COOKIE_DOMAIN: 'host-only' }, deployment);
void deployed;
export const syncModules: readonly string[] | undefined = config.syncModules;
const handler: SharedIdEdgeHandler = createHandler({ config, modules: [geo, keeper] });
const platform: PlatformInfo = { clientIp: '203.0.113.1', isEU: false };

// Several sites from one deployment: SID_HOSTS, and a platform's settings for a host (as Cloudflare custom metadata).
const sites: EnvSettings = settingsFromEnv({ SID_HOSTS: '{"www.example.com":{"SID_COOKIE_DOMAIN":"example.com"}}' }, deployment);
export const siteHosts: ReadonlyMap<string, SharedIdEdgeConfig> | undefined = resolveHosts({}, deployment) ?? sites.hosts;
export const multiSite: SharedIdEdgeHandler = createHandler({
  ...sites,
  hostConfig: request => (hostKey(new URL(request.url)) === 'saas.example.com' ? configForHost({}, hostOverrides({ SID_COOKIE_DOMAIN: 'example.com' }, 'metadata'), 'metadata', deployment) : undefined),
  modules: [geo]
});

export async function payload(request: Request): Promise<PayloadV1> {
  const response = await handler(request, platform);
  return await response.json() as PayloadV1;
}

// A module reporting to the shared traffic signal, and an adapter passing the platform's verdict.
const kind: BotKind = 'declared';
const report: TrafficReport = { bot: true, botKind: kind, proxy: 'relay', score: 12, internal: false };
export const crawler: EdgeModule = defineModule({ name: 'crawler', run: () => ({ traffic: report }) });
export const verified: PlatformInfo = { traffic: { bot: true, botKind: 'verified', score: 1 } };
const merged: TrafficSignal | undefined = mergeTraffic([{ source: 'platform', report }]);
export const skipped: boolean = skipsBot(config, merged);
const sources: readonly string[] = merged?.sources ?? [];
// @ts-expect-error - the merged signal's sources are read-only
sources.push('forged');

// @ts-expect-error - the handler's platform info is read-only
platform.country = 'US';

// An adapter's plumbing: a handler that answers with a 500 on invalid settings, and a response for a platform that
// keeps one value per header name.
export const guarded: SharedIdEdgeHandler = handlerOrMisconfigured<SharedIdEdgeHandler>(
  () => createHandler({ config: resolveConfig({}) }),
  () => () => Promise.resolve(new Response('misconfigured', { status: 500 }))
);
export async function platformResponse(request: Request): Promise<{ status: number; headers: Record<string, string>; cookies: readonly string[] }> {
  try {
    const response = await guarded(request);
    const split: SplitHeaders = splitHeaders(response.headers);
    return { status: response.status, headers: split.headers, cookies: split.cookies };
  } catch (error) {
    logRequestFailure(error);
    return { status: 500, headers: {}, cookies: [] };
  }
}
export function platformFromHeaders(headers: Headers, env: Readonly<Record<string, string | undefined>>): PlatformInfo {
  const origin: { readonly publicOrigin?: string } = publicOriginFromEnv(env);
  const ip: string | undefined = headerValue(headers, 'x-client-ip');
  return { ...(ip === undefined || origin.publicOrigin === '' ? {} : { clientIp: ip }), ...locationWithEU({ country: headerValue(headers, 'x-country') }) };
}
export const geoHeaders: Partial<Record<'country' | 'city', string>> = parseHeaderMap('{"country":"x-geo"}', 'SID_LOCATION_HEADERS', ['country', 'city'], '{"country":"x-geo"}');
export const validName: boolean = isHeaderName('x-geo');
export const unreachablePath: boolean = hasDotSegment('/m/../x');
export const viewerIp: string | undefined = parseViewerAddress('2001:db8::1:443');
const parsedIp: ParsedIp | undefined = parseIp('192.0.2.1');
export const ipVersion: 4 | 6 | undefined = parsedIp?.version;

export const booleanSetting: boolean = booleanFromEnv('true', false);

// A platform that hands the settings over with each request: the handler, rebuilt only when a setting changes, for a
// request moved onto the public origin.
export const settingNames: readonly string[] = SETTING_NAMES;
// @ts-expect-error - the setting names are read-only
SETTING_NAMES.push('SID_EXTRA');
const handlerFor: (env: Readonly<Record<string, string | undefined>>) => SharedIdEdgeHandler = cachedByEnv(
  (env: Readonly<Record<string, string | undefined>>): SharedIdEdgeHandler => createHandler({ config: resolveConfig(env) })
);
export async function perRequestSettings(request: Request, env: Readonly<Record<string, string | undefined>>): Promise<Response> {
  const publicRequest: Request = await withPublicOrigin(request, env['SID_PUBLIC_ORIGIN']);
  return handlerFor(env)(publicRequest);
}

// Every value of a duplicated cookie, in header order.
const duplicates: string[] = cookieValues('_pubcid=a; _pubcid=b', '_pubcid');
void duplicates;

// Trusted-upstream mode: an adapter that supports it opts in, and wraps its handler.
const unsupported: Readonly<Record<string, string | undefined>> = refuseTrustedUpstream({ SID_COOKIE_DOMAIN: 'host-only' });
const proxyTrust: TrustedUpstreamOptions = { trustProxy: false };
const upstream: TrustedUpstream | undefined = trustedUpstreamFromEnv({ SID_UPSTREAM_SECRETS: '["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]', SID_LOCATION_HEADERS: '{"country":"x-sid-country"}' }, proxyTrust);
export const upstreamHandler: SharedIdEdgeHandler = withTrustedUpstream(createHandler(settingsFromEnv(unsupported, { requireCookieDomain: true })), upstream);
const forwarded: ForwardedHeaders = { clientIp: 'x-sid-client-ip', location: { country: 'x-sid-country' } };
export const forwardedInfo: PlatformInfo = forwardedPlatformInfo(new Headers({ 'x-sid-client-ip': '192.0.2.1' }), forwarded);
export const upstreamDefaults: readonly string[] = [DEFAULT_UPSTREAM_AUTH_HEADER, DEFAULT_UPSTREAM_HOST_HEADER];
export const forwardedIp: string | undefined = clientIpFromHeader('x-forwarded-for', '192.0.2.1, 192.0.2.2');
export const forwardedHost: string | undefined = parseForwardedHost('www.example.com:443');
export const city: string = utf8Header('MÃ¼nchen');
// @ts-expect-error - the secrets are read-only
upstream?.secrets.push('x');

// A consent provider (a module's consent hook), and the decision with and without providers.
export const provider: EdgeModule = defineModule({
  name: 'provider',
  consent: ({ cookies }: ConsentHookContext): ConsentSignal | undefined => (cookies.get('choice') === 'no' ? { consent: 'denied', reason: 'refused' } : undefined),
  run: () => undefined
});
const consent = readConsent(new URL('https://www.example.com/_sid/v1?gdpr=1'), new Headers(), new Map(), {});
const signal: ConsentSignal | undefined = consentSignal(new ModuleRegistry([provider]), config, { request: new Request('https://www.example.com/'), url: new URL('https://www.example.com/'), platform: {}, consent, cookies: new Map() });
export const decided: StorageDecision = storageDecisionWith(config, consent, signal);
export const withoutProviders: StorageDecision = storageDecision(config, consent);
// @ts-expect-error - a signal is granted or denied, nothing else
export const maybe: ConsentSignal = { consent: 'maybe' };

// A consent module's restrictions (a module's restrict hook), as core collects them.
export const restricting: EdgeModule = defineModule({
  name: 'restricting',
  restrict: ({ url }: ConsentHookContext): ConsentRestrictions | undefined => (url.searchParams.has('nodata') ? { userData: 'no data', vendors: 'no data', purposes: { 7: 'no data' } } : undefined),
  run: () => undefined
});
export const restricted: ConsentRestrictions | undefined = consentRestrictions(new ModuleRegistry([restricting]), config, { request: new Request('https://www.example.com/'), url: new URL('https://www.example.com/'), platform: {}, consent, cookies: new Map() });
export const restrictionReason: RestrictionReason = 'restricting: no data';
// @ts-expect-error - purposes are reasons by purpose number
export const badRestrictions: ConsentRestrictions = { purposes: { 7: true } };

// The rate limiter an adapter wires to its platform's counter (sync or async), and the request limits.
const limiter: RateLimiter = (request: RateLimitRequest) => request.route === 'v1' || request.clientIp !== undefined || request.host === '';
export const rateLimited: SharedIdEdgeHandler = createHandler({ config, rateLimit: limiter });
export const asyncRateLimited: SharedIdEdgeHandler = createHandler({ config, rateLimit: () => Promise.resolve(true) });
export const limits: number = MAX_URL_BYTES + MAX_COOKIE_BYTES;

// A module that sends requests from run to the hosts it declares (`fetching`), through core's `context.fetch`.
const lookupHosts: ModuleFetching = { hosts: ['api.vendor.example'] };
const lookupInit: ModuleFetchInit = { method: 'POST', body: new TextEncoder().encode('{}'), timeoutMs: 100 };
export const lookup: EdgeModule = defineModule({
  name: 'lookup',
  fetching: lookupHosts,
  run: async ({ fetch }) => {
    const send: ModuleFetch | undefined = fetch;
    if (send === undefined) return undefined;
    const response = await send('https://api.vendor.example/id', lookupInit);
    return response.ok ? { eids: [{ source: 'vendor.example', uids: [{ id: await response.text(), atype: 1 }] }] } : undefined;
  }
});
export const lookupLimit: number = moduleFetchLimitMs(50);
