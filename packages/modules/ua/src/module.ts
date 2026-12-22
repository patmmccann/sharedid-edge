import { defineModule, type ConsentContext, type EdgeModule, type ModuleContext, type ModuleResult, type RestrictionReason } from '@sharedid-edge/core';
import { readClientHints, type BrandVersion, type ClientHints } from './client-hints.js';
import { crawlerMatcher, type CrawlerList } from './crawlers.js';
import { botParser, type BotTest, type ParsedUserAgent, type UserAgentParser } from './parse.js';

/** OpenRTB 2.6 `BrandVersion`: a brand and its version split into components (`["131", "0", "6778", "86"]`). */
export interface SuaBrandVersion {
  readonly brand: string;
  readonly version?: readonly string[];
}

/** OpenRTB 2.6 `UserAgent` (`device.sua`), the structured user agent. */
export interface StructuredUserAgent {
  readonly browsers?: readonly SuaBrandVersion[];
  readonly platform?: SuaBrandVersion;
  /** 1 when the browser prefers a mobile experience, 0 otherwise. */
  readonly mobile?: 0 | 1;
  readonly architecture?: string;
  readonly bitness?: string;
  readonly model?: string;
  /** 1: low-entropy Client Hints only; 2: high-entropy Client Hints too; 3: parsed from the User-Agent. */
  readonly source: 1 | 2 | 3;
}

/**
 * OpenRTB 2.6 `device.devicetype` (AdCOM device types) this module sends: 2 personal computer, 3 connected TV,
 * 4 phone, 5 tablet, 7 set-top box.
 */
export type DeviceType = 2 | 3 | 4 | 5 | 7;

/**
 * The shared traffic signal, `device.ext.traffic` (sharedid-edge#5). This module reports only self-identified
 * crawlers: `{ bot: true, botKind: 'declared', sources: ['ua'] }`.
 */
export interface TrafficSignal {
  readonly bot: boolean;
  readonly botKind?: 'verified' | 'declared' | 'likely';
  readonly sources: readonly string[];
}

/** The `device` fields this module fills. */
export interface UaDevice {
  readonly ua?: string;
  readonly sua?: StructuredUserAgent;
  readonly devicetype?: DeviceType;
  readonly make?: string;
  readonly model?: string;
  readonly os?: string;
  readonly osv?: string;
  readonly ext?: { readonly traffic: TrafficSignal };
}

/** The `parser` setting: `isbot` only checks the User-Agent for bots; `bowser` parses it fully. */
export type UaParserName = 'isbot' | 'bowser';

/** The module's settings, from `SID_MODULE_CONFIG.ua`. */
export interface UaSettings {
  /** Also send the raw User-Agent as `device.ua`. Off by default: Prebid.js sends it already. */
  readonly ua: boolean;
  /** How to parse the User-Agent; undefined uses the module's own parser (`isbot` for the built-in module). */
  readonly parser?: UaParserName;
}

/**
 * Reads the module's `SID_MODULE_CONFIG` entry. Throws on an unknown key or a value of the wrong type, so a typo
 * fails loudly; the worker then reports the module as an `error`.
 */
export function uaSettings(config: Readonly<Record<string, unknown>>): UaSettings {
  // The Cloudflare Snippet runs this when it's built and bundles the result as the module's config, with esbuild's
  // `define` setting this flag, so there the entry is already parsed and the rest of the parser drops out of the bundle.
  if ((globalThis as { __SID_PREVALIDATED__?: boolean }).__SID_PREVALIDATED__ === true) return config as unknown as UaSettings;
  for (const key of Object.keys(config)) {
    if (key !== 'ua' && key !== 'parser') throw new TypeError(`ua: unknown setting "${key}"`);
  }
  const ua = config['ua'];
  if (ua !== undefined && typeof ua !== 'boolean') throw new TypeError('ua: "ua" must be true or false');
  const parser = config['parser'];
  if (parser !== undefined && parser !== 'isbot' && parser !== 'bowser') throw new TypeError('ua: "parser" must be "isbot" or "bowser"');
  return { ua: ua ?? false, ...(parser === undefined ? {} : { parser }) };
}

/** Why only low-entropy fields are sent; see `highEntropyDenial`. */
export type HighEntropyDenial = 'gpc' | 'coppa' | 'us-privacy' | 'tcf: no TC string' | 'tcf: invalid TC string' | RestrictionReason;

/**
 * Why high-entropy device data (full versions, the OS version, model, architecture, bitness, the raw User-Agent) must
 * be left out, or undefined if it may be sent. It's left out with Global Privacy Control, for a request subject to
 * COPPA, with a `us_privacy` string that opts out of sale, when a consent module restricts `userData` (with its
 * reason), with an invalid TC string, or when GDPR applies and there's no TC string. The device class, OS name, maker, browser brands with major versions and the traffic signal are
 * always sent.
 */
export function highEntropyDenial(consent: ConsentContext): HighEntropyDenial | undefined {
  if (consent.gpc) return 'gpc';
  if (consent.coppa) return 'coppa';
  if (consent.usPrivacy?.charAt(2).toUpperCase() === 'Y') return 'us-privacy';
  // Builds without a restrict hook (NO_CONSENT_RESTRICTIONS in core) leave the check out.
  if ((globalThis as { __SID_NO_CONSENT_RESTRICTIONS__?: boolean }).__SID_NO_CONSENT_RESTRICTIONS__ !== true && consent.restricted?.userData !== undefined) return consent.restricted.userData as RestrictionReason;
  if (consent.tcString !== undefined) return consent.tcf === undefined ? 'tcf: invalid TC string' : undefined;
  if (consent.gdprApplies === true) return 'tcf: no TC string';
  return undefined;
}

const VERSION = /^[0-9]+(?:\.[0-9]+){0,5}$/;

/** A version as OpenRTB's list of components, or undefined if it isn't dotted digits. */
export function versionComponents(version: string | undefined): string[] | undefined {
  return version !== undefined && VERSION.test(version) ? version.split('.') : undefined;
}

/** The major version: the first component. */
function major(version: string | undefined): string | undefined {
  return versionComponents(version)?.[0];
}

/**
 * Chromium's reduced User-Agent sends `131.0.0.0` whatever the build: only the major version is real. Other
 * versions are kept as given.
 */
function uaVersion(version: string | undefined): string[] | undefined {
  const parts = versionComponents(version);
  if (parts === undefined) return undefined;
  return parts.length === 4 && parts.slice(1).every(p => p === '0') ? parts.slice(0, 1) : parts;
}

function brandVersion(brand: string, version: readonly string[] | undefined): SuaBrandVersion {
  return version === undefined ? { brand } : { brand, version };
}

const DESKTOP_PLATFORMS: ReadonlySet<string> = new Set(['windows', 'macos', 'linux', 'chrome os', 'chromium os']);

/**
 * The OpenRTB device type. The `Sec-CH-UA-Mobile` hint comes first (a phone, or a tablet when the User-Agent says
 * so); then the parsed User-Agent's device class (phone 4, tablet 5, smart TV 3, set-top box 7, desktop 2); then a
 * desktop OS means a personal computer.
 */
export function deviceType(hints: ClientHints, parsed: ParsedUserAgent): DeviceType | undefined {
  if (hints.mobile === true) return parsed.type === 'tablet' ? 5 : 4;
  if (hints.mobile === false && hints.platform !== undefined && DESKTOP_PLATFORMS.has(hints.platform.toLowerCase())) return 2;
  switch (parsed.type) {
    case 'mobile': return 4;
    case 'tablet': return 5;
    case 'tv': return 3;
    case 'set-top-box': return 7;
    case 'desktop': return 2;
    case undefined: break;
  }
  const os = hints.platform ?? parsed.os?.name;
  return os !== undefined && DESKTOP_PLATFORMS.has(os.toLowerCase()) ? 2 : undefined;
}

/**
 * The OS version from `Sec-CH-UA-Platform-Version`. On Windows that's the platform API version, not the release:
 * 13 and up is Windows 11, 1 to 10 is Windows 10, and 0 is earlier (left out).
 */
export function hintOsVersion(platform: string | undefined, platformVersion: string): string | undefined {
  const parts = versionComponents(platformVersion);
  if (parts === undefined) return undefined;
  if (platform?.toLowerCase() !== 'windows') return platformVersion;
  const release = Number(parts[0]);
  return release >= 13 ? '11' : release >= 1 ? '10' : undefined;
}

/**
 * Maps the request's Client Hints and User-Agent to OpenRTB 2.6 `device` fields. Hints are preferred; the parsed
 * User-Agent fills what they don't give. With `highEntropy: false` only low-entropy fields are returned (see
 * `highEntropyDenial`). The traffic signal is always included for a self-identified bot.
 */
export function uaDevice(
  hints: ClientHints,
  userAgent: string | undefined,
  options: { readonly highEntropy: boolean; readonly includeUa: boolean; readonly parser?: UserAgentParser; readonly isBot?: BotTest }
): UaDevice | undefined {
  const parsed: ParsedUserAgent = userAgent === undefined ? { bot: false } : (options.parser ?? botParser)(userAgent, options.isBot);
  const { highEntropy } = options;
  const devicetype = deviceType(hints, parsed);

  const os = hints.platform ?? parsed.os?.name;
  let osv: string | undefined;
  if (highEntropy) {
    if (hints.platformVersion !== undefined) osv = hintOsVersion(hints.platform, hints.platformVersion);
    // The parsed version only describes the hinted OS if the parser agrees on its name.
    else if (parsed.os !== undefined && (hints.platform === undefined || hints.platform.toLowerCase() === parsed.os.name.toLowerCase())) osv = parsed.os.version;
  }
  const model = highEntropy ? hints.model ?? parsed.model : undefined;
  const make = parsed.vendor;

  const sua = structuredUserAgent(hints, parsed, { highEntropy, devicetype, osv });
  const device: UaDevice = {
    ...(options.includeUa && highEntropy && userAgent !== undefined ? { ua: userAgent } : {}),
    ...(sua === undefined ? {} : { sua }),
    ...(devicetype === undefined ? {} : { devicetype }),
    ...(make === undefined ? {} : { make }),
    ...(model === undefined ? {} : { model }),
    ...(os === undefined ? {} : { os }),
    ...(osv === undefined ? {} : { osv }),
    ...(parsed.bot ? { ext: { traffic: { bot: true, botKind: 'declared', sources: ['ua'] } } } : {})
  };
  return Object.keys(device).length === 0 ? undefined : device;
}

function hintBrands(brands: readonly BrandVersion[], full: boolean): SuaBrandVersion[] {
  return brands.map(b => brandVersion(b.brand, full ? versionComponents(b.version) : versionComponents(major(b.version))));
}

/**
 * `device.sua`: from Client Hints when the browser sent any (`source` 1, or 2 with high-entropy hints), else from the
 * parsed User-Agent (`source` 3).
 */
function structuredUserAgent(
  hints: ClientHints,
  parsed: ParsedUserAgent,
  context: { readonly highEntropy: boolean; readonly devicetype: DeviceType | undefined; readonly osv: string | undefined }
): StructuredUserAgent | undefined {
  const { highEntropy } = context;
  if (hints.brands !== undefined || hints.platform !== undefined || hints.mobile !== undefined) {
    const full = highEntropy ? hints.fullVersionList : undefined;
    const browsers = full !== undefined ? hintBrands(full, true) : hints.brands === undefined ? undefined : hintBrands(hints.brands, false);
    const platformVersion = highEntropy && hints.platformVersion !== undefined ? versionComponents(hints.platformVersion) : undefined;
    const architecture = highEntropy ? hints.architecture : undefined;
    const bitness = highEntropy ? hints.bitness : undefined;
    const model = highEntropy ? hints.model : undefined;
    const high = full !== undefined || platformVersion !== undefined || architecture !== undefined || bitness !== undefined || model !== undefined;
    return {
      ...(browsers === undefined || browsers.length === 0 ? {} : { browsers }),
      ...(hints.platform === undefined ? {} : { platform: brandVersion(hints.platform, platformVersion) }),
      ...(hints.mobile === undefined ? {} : { mobile: hints.mobile ? 1 : 0 }),
      ...(architecture === undefined ? {} : { architecture }),
      ...(bitness === undefined ? {} : { bitness }),
      ...(model === undefined ? {} : { model }),
      source: high ? 2 : 1
    };
  }
  if (parsed.browser === undefined && parsed.os === undefined) return undefined;
  const browserVersion = highEntropy ? uaVersion(parsed.browser?.version) : versionComponents(major(parsed.browser?.version));
  return {
    ...(parsed.browser === undefined ? {} : { browsers: [brandVersion(parsed.browser.name, browserVersion)] }),
    ...(parsed.os === undefined ? {} : { platform: brandVersion(parsed.os.name, versionComponents(context.osv)) }),
    ...(context.devicetype === undefined ? {} : { mobile: context.devicetype === 4 ? 1 : 0 }),
    source: 3
  };
}

/**
 * The User-Agent to parse. Behind CloudFront, a User-Agent the origin request policy doesn't forward arrives as
 * `Amazon CloudFront`, which describes the CDN, not the visitor.
 */
function visitorUserAgent(headers: Headers): string | undefined {
  const ua = headers.get('User-Agent')?.trim();
  return ua === undefined || ua === '' || ua === 'Amazon CloudFront' ? undefined : ua;
}

/** A crawler list from scheduled data: the shape of `SnapshotCache.current` from `@sharedid-edge/data-updates`. */
export type CrawlerSnapshot = () => { readonly data: CrawlerList; readonly checkedAt: number } | undefined;

/** Scheduled crawler-list options for {@link createUaModule}. */
export interface UaCrawlerOptions {
  /** The current snapshot; read on each request, never refreshed by the module. */
  readonly snapshot: CrawlerSnapshot;
  /** Past this age since the last successful check, the list is still used and the module reports `stale`. */
  readonly maxAgeMs: number;
  /** Optional: past this age (at least `maxAgeMs`), the compiled-in list is used instead, still reported `stale`. */
  readonly expireAfterMs?: number;
  /** The clock, for the snapshot's age; `Date.now` by default. */
  readonly now?: () => number;
}

/** A snapshot up to this far ahead of the clock is clock skew between hosts (age 0), as in `@sharedid-edge/data-updates`. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The bot test for this request from a scheduled crawler list, and whether the module reports `stale`: the list while
 * it's usable (stale past `maxAgeMs`); the compiled-in list (`isBot` undefined), stale, when there's no snapshot, it's
 * expired or too far ahead of the clock, or it doesn't compile.
 */
function scheduledBotTest(crawlers: UaCrawlerOptions | undefined): { readonly isBot?: BotTest; readonly stale: boolean } {
  if (crawlers === undefined) return { stale: false };
  const current = crawlers.snapshot();
  if (current === undefined) return { stale: true };
  const age = (crawlers.now ?? Date.now)() - current.checkedAt;
  if (age < -CLOCK_SKEW_MS || (crawlers.expireAfterMs !== undefined && age > crawlers.expireAfterMs)) return { stale: true };
  let isBot: BotTest;
  try { isBot = crawlerMatcher(current.data); } catch { return { stale: true }; }
  return { isBot, stale: age > crawlers.maxAgeMs };
}

/**
 * Builds the `ua` module: the request's User-Agent Client Hints and User-Agent as the `/v1` payload's OpenRTB 2.6
 * `ortb2.device` (`sua`, `devicetype`, `os`, `osv`, `make`, `model`, and `ua` when enabled), plus the shared traffic
 * signal `device.ext.traffic` for self-identified crawlers. High-entropy fields are left out under
 * `highEntropyDenial`; the traffic signal is always sent.
 *
 * `parser` reads the User-Agent unless the `parser` setting picks another: `botParser` (the default, setting
 * `"isbot"`) only detects bots. `bowser` is the parser for the setting `"bowser"`: pass `bowserParser` from
 * `@sharedid-edge/module-ua/bowser` (as `uaModuleWithBowser` does) to make it available. Without it, that setting
 * makes the module an `error`, so a deployment that asks for Bowser without building it in notices.
 *
 * `crawlers` gives the parsers a crawler list from scheduled data in place of isbot's compiled-in one (see
 * {@link UaCrawlerOptions}). Without a usable snapshot, the compiled-in list decides and the module reports `stale`.
 *
 * It also runs on `/sync` (Prebid.js's `pixelUrl`), where there's no payload: there it only checks whether the
 * User-Agent names a bot, and reports that as its traffic report, so `SID_SKIP_BOTS` covers the pixel call too. No
 * Client Hints are read and no device data is built there.
 */
export function createUaModule(
  options: { readonly parser?: UserAgentParser; readonly bowser?: UserAgentParser; readonly crawlers?: UaCrawlerOptions } = {}
): EdgeModule {
  const { parser = botParser, bowser, crawlers } = options;
  if (crawlers !== undefined && (!Number.isFinite(crawlers.maxAgeMs) || crawlers.maxAgeMs < 0 ||
    (crawlers.expireAfterMs !== undefined && (!Number.isFinite(crawlers.expireAfterMs) || crawlers.expireAfterMs < crawlers.maxAgeMs)))) {
    throw new TypeError('Invalid crawler list maximum age');
  }
  const parserFor = (name: UaParserName | undefined): UserAgentParser => {
    if (name === undefined) return parser;
    if (name === 'isbot') return botParser;
    if (bowser === undefined) throw new Error('ua: "parser": "bowser" needs a build with Bowser');
    return bowser;
  };
  return defineModule({
    name: 'ua',
    // Also on /sync, for the bot test alone: its report counts towards SID_SKIP_BOTS there, as the bot module's does.
    routes: ['v1', 'sync'],
    run({ request, route, consent, config }: ModuleContext): ModuleResult | undefined {
      const settings = uaSettings(config);
      const { isBot, stale } = scheduledBotTest(crawlers);
      if (route === 'sync') {
        const userAgent = visitorUserAgent(request.headers);
        const bot = userAgent !== undefined && parserFor(settings.parser)(userAgent, isBot).bot;
        if (bot) return { traffic: { bot: true, botKind: 'declared' }, ...(stale ? { stale: true } : {}) };
        return stale ? { stale: true } : undefined;
      }
      const device = uaDevice(readClientHints(request.headers), visitorUserAgent(request.headers), {
        highEntropy: highEntropyDenial(consent) === undefined,
        includeUa: settings.ua,
        parser: parserFor(settings.parser),
        ...(isBot === undefined ? {} : { isBot })
      });
      const flag = stale ? { stale: true } : {};
      return device === undefined ? (stale ? flag : undefined) : { ortb2: { device }, ...flag };
    }
  });
}
