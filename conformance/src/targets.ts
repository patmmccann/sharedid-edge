import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EU_COUNTRY_CODES } from '@sharedid-edge/core';
import type { BuildOption } from './cases.js';
import { NO_LIMITATIONS, type Limitation, type Limitations, type Refusal } from './check.js';
import { freePort } from './emulator.js';
import { startDockerTarget } from './docker-nginx.js';
import { startFastlyTarget } from './fastly-viceroy.js';
import { stubbedVendors } from './vendor-stub.js';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface RunningTarget {
  readonly baseUrl: string;
  /**
   * The origin the implementation builds request URLs from: the case file's SID_PUBLIC_ORIGIN where the adapter reads
   * it, otherwise `baseUrl`. The Worker always sees the real request URL, so for `wrangler` it's `baseUrl`.
   */
  readonly publicOrigin: string;
  /**
   * Rewrites a case's request headers for this target. Cases describe the visitor's location with Cloudflare's
   * visitor location headers, which the Node.js target reads (with SID_TRUST_PROXY); for workerd they become
   * `request.cf`.
   */
  readonly requestHeaders: (headers: Readonly<Record<string, string>>) => Record<string, string>;
  /**
   * Payload paths the platform has no data for, such as `ortb2.device.geo.metro` where the platform reports no metro
   * code. The runner checks they're absent instead of their expected values (see `runCase`). Keep this to what the
   * platform genuinely doesn't provide, and document it in the adapter's README.
   */
  readonly unavailable: readonly string[];
  /**
   * Cases the platform can't pass, by `file#case name`, and files whose configuration the adapter refuses, by file name,
   * each with the reason and the failures it expects (`Limitation` and `Refusal` in check.ts). The runner reports a
   * case as TODO when it fails only as expected, and fails the run when it fails otherwise or passes. Only for a
   * documented limitation of the platform itself, never to skip a failure of the adapter; the adapter's README says
   * what it means for publishers.
   */
  readonly limitations: Limitations;
  /**
   * The vendor stubs' URLs (vendor-stub.ts), by module, when the target runs them: the Node.js and docker targets, for a
   * configuration whose SID_MODULES lists `id5` or `intentiq`. Their `GET /__requests` lists what the server sent
   * (id5-checks.ts, intentiq-checks.ts).
   */
  readonly vendorStubs?: Readonly<Record<string, string>>;
  stop(): Promise<void>;
}


export type TargetName = 'node' | 'docker' | 'wrangler' | 'lambda' | 'lambda-aws-emulator' | 'lambda-edge' | 'lambda-edge-viewer' | 'vercel' | 'azure' | 'gcp' | 'akamai' | 'fastly';

const ROOT = join(import.meta.dirname, '..', '..');

/**
 * `node --import` of the upstream stand-in (upstream-stand-in.ts), for every target process run with Node.js: forwarding
 * modules' requests get the stand-in's answer, and any other request that would leave the machine fails.
 */
const STAND_IN = ['--import', pathToFileURL(join(ROOT, 'conformance/dist/upstream-preload.js')).href];

/**
 * For `wrangler dev`: a Worker entry point that installs the upstream stand-in, then exports `entry` (relative to the
 * Cloudflare adapter's folder). Written to its `.sharedid-modules/`, which git ignores; returns its path from there.
 */
function standInWorker(entry: string): string {
  const dir = join(ROOT, 'packages/adapters/cloudflare/.sharedid-modules');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'conformance.ts'), [
    '// Written by conformance/src/targets.ts: the upstream stand-in first, then the Worker under test.',
    "import '../../../../conformance/src/upstream-preload.ts';",
    `export { default } from '../${entry}';`,
    ''
  ].join('\n'));
  return '.sharedid-modules/conformance.ts';
}

async function waitUntilUp(baseUrl: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const state = { exited: false };
  child.once('exit', () => { state.exited = true; });
  while (Date.now() < deadline) {
    if (state.exited) throw new Error(`target exited before it was ready (${baseUrl})`);
    try {
      // Any response, even a 404, means the server is up.
      await fetch(new URL('/__conformance_ready', baseUrl));
      return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw new Error(`target didn't start within ${String(timeoutMs)} ms (${baseUrl})`);
}

function stopper(child: ChildProcess): () => Promise<void> {
  return () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => { resolve(); });
    child.kill();
  });
}

/** Cloudflare's visitor location headers and the `request.cf` fields they come from. */
const LOCATION_HEADERS: Readonly<Record<string, string>> = {
  'cf-ipcountry': 'country',
  'cf-region-code': 'regionCode',
  'cf-ipcity': 'city',
  'cf-postal-code': 'postalCode',
  'cf-metro-code': 'metroCode',
  'cf-iplatitude': 'latitude',
  'cf-iplongitude': 'longitude',
  'cf-timezone': 'timezone',
  'cf-ipcontinent': 'continent'
};

/**
 * For `wrangler dev`: passes the case's visitor location headers to the worker as `request.cf`, and nothing else.
 * Locally, workerd fills `request.cf` from Cloudflare's view of the machine running the suite (or, offline,
 * Miniflare's placeholder, which includes a Bot Management score), and the only way to replace it per request is
 * Miniflare's `MF-CF-Blob` header (the JSON `cf` object Miniflare itself sends with `dispatchFetch`). It's sent on
 * every request, so results don't depend on where the suite runs. `clientAcceptEncoding` is kept empty, as in
 * Miniflare's default, so responses aren't compressed.
 */
function asRequestCf(headers: Readonly<Record<string, string>>): Record<string, string> {
  const cf: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const field = LOCATION_HEADERS[name.toLowerCase()];
    if (field !== undefined) cf[field] = value;
  }
  // Cloudflare sets isEUCountry ("1" for the 27 EU member states) whenever it knows the country; the Worker reads it
  // with the country code (GDPR_COUNTRY_CODES adds the EEA, the UK and Turkey) to decide whether GDPR applies.
  const country = cf['country'];
  if (country !== undefined && country !== '') cf['isEUCountry'] = EU_COUNTRY_CODES.has(country.toUpperCase()) ? '1' : '0';
  return { ...headers, 'MF-CF-Blob': JSON.stringify({ ...cf, clientAcceptEncoding: '' }) };
}

/** What each target's platform doesn't report; see `RunningTarget.unavailable`. */
const UNAVAILABLE: Readonly<Record<TargetName, readonly string[]>> = {
  node: [],
  docker: [],
  wrangler: [],
  lambda: [],
  // No location at all, so the cases that need one are limitations instead (see LIMITATIONS).
  'lambda-aws-emulator': [],
  'lambda-edge': [],
  // No location at all with viewer-request, so the cases that need one are limitations instead (see LIMITATIONS).
  'lambda-edge-viewer': [],
  // Vercel's geolocation headers have no metro (DMA) code.
  vercel: ['ortb2.device.geo.metro'],
  // The stand-in's rule set passes every location field, so nothing is missing here; the real Front Door template
  // passes only the country (see the adapter's README).
  azure: [],
  // The load balancer's location variables are the country, subdivision, city and coordinates: no metro code, postal
  // code or time zone (so no utcoffset).
  gcp: ['ortb2.device.geo.metro', 'ortb2.device.geo.zip', 'ortb2.device.geo.utcoffset'],
  // EdgeScape's userLocation has every location field (its zipCode only when it names one postal code).
  akamai: [],
  // Fastly's geolocation has a UTC offset but no IANA time zone, and the geo module computes utcoffset from the time
  // zone (with Intl, which Fastly Compute's runtime doesn't have either).
  fastly: ['ortb2.device.geo.utcoffset']
};

/** The cases of `file` named in `names`, each with `limitation`. */
function limited(file: string, limitation: Limitation | Refusal, names: readonly string[]): [string, Limitation | Refusal][] {
  return names.map(name => [`${file}#${name}`, limitation]);
}

/** Each of `files`, whose configuration the adapter refuses: a configuration error's 500 for every request. */
function refused(reason: string, files: readonly string[]): [string, Refusal][] {
  return files.map(file => [file, { reason, status: 500 }]);
}

/**
 * A target's limitations from `file#case name` and `file` entries. A whole file can only be a refusal: a limitation
 * that leaves the response's status alone must name each case, with the failures it expects.
 */
function limitations(entries: readonly [string, Limitation | Refusal][]): Limitations {
  const cases: Record<string, Limitation | Refusal> = {};
  const files: Record<string, Refusal> = {};
  for (const [key, limitation] of entries) {
    if (key.includes('#')) cases[key] = limitation;
    else if ('status' in limitation) files[key] = limitation;
    else throw new Error(`${key}: a whole case file can only be listed as refused; list its cases, with the failures they expect`);
  }
  return { cases, files };
}

/**
 * The failures of a platform that gives no location: the geo module reports `empty`, and the location fields are
 * missing.
 */
const NO_GEO_FAILURES: readonly RegExp[] = [/^json ortb2\.device\.geo\.\w+: absent, expected /, /^json ext\.modules\.geo\.status: "empty", expected "ok"$/];
/**
 * The failures of a platform that gives no location where GDPR would follow from the country: it doesn't apply, so the
 * SharedID (and the ec module's ID) is set, or kept, rather than refused or deleted.
 */
const GDPR_NOT_FROM_LOCATION_FAILURES: readonly RegExp[] = [
  /^expected no cookies, got (?:ts-ec, )?_pubcid, _pubcid_sv$/,
  /^cookie _pubcid(?:_sv)?: value "[\da-f-]{36}", expected ""$/,
  /^cookie _pubcid(?:_sv)?: Max-Age 31536000, expected 0$/,
  /^header x-sharedid-status: null, expected "denied: tcf: GDPR applies and there is no TC string"$/,
  /^json ext\.modules\.ec\.status: "ok", expected "empty"$/,
  /^json ortb2: \{"user":\{"ext":\{"eids":\[\{"source":"ts\.iabtechlab\.com","uids":\[[^\]]*\]\}\]\}\}\}, expected absent$/
];
/**
 * The failures of a target whose client IP is the loopback address: the `ip` module reports it, the `ec` module's
 * prefix is its HMAC, and the IP database modules find nothing for it.
 */
const IP_FAILURES: readonly RegExp[] = [/^json ortb2\.device\.ip: "127\.0\.0\.1", expected "[^"]+"$/, /^json ortb2\.device\.ipv6: absent, expected "[^"]+"$/];
const EC_PREFIX_FAILURES: readonly RegExp[] = [/^cookie ts-ec: value "[\da-f]{64}\.[A-Za-z\d]{6}" doesn't match \//];
const IP_LOOKUP_FAILURES: readonly RegExp[] = [
  /^json ortb2\.device\.geo\.(?:type|country|ipservice): absent, expected /,
  /^json ortb2\.device\.ext\.traffic\.(?:proxy|sources): absent, expected /,
  /^json ext\.modules\.(?:dbip|maxmind|ip2location)\.status: "empty", expected "ok"$/
];
/** The encrypted-ip module's failures when it can't encrypt: `error`, and no value for any recipient. */
const NO_ENCRYPTION_FAILURES: readonly RegExp[] = [
  /^json ext\.modules\.encrypted-ip\.status: "error", expected "ok"$/,
  /^json ext\.modules\.encrypted-ip\.stale: absent, expected true$/,
  /^json eip\.(?:google|pbs\.[\w.:-]+)\.(?:value|kid): undefined doesn't match \//,
  /^json eip\.pbs\.[\w.:-]+\.stale: absent, expected true$/
];

/**
 * Cases a target can't pass, by `file#case name`, and files whose configuration its adapter refuses, by file name; see
 * `RunningTarget.limitations`. Each limitation names the failures it expects, so any other failure of the case fails
 * the run.
 *
 * AWS Emulator, with nothing in front of the function URL (SID_BEHIND_CLOUDFRONT=false):
 * - No location: that's CloudFront's (its CloudFront-Viewer-* headers), so the geo module has nothing, and GDPR can't
 *   follow from the visitor's country.
 * - The client IP is the connection's (`requestContext.http.sourceIp`), which the suite can't choose: it's always the
 *   loopback address, so the cases that set one (through X-Forwarded-For) for the ip, ec, encrypted-ip, dbip, maxmind
 *   and ip2location modules can't pass.
 * - AWS Emulator answers every request that carries an Origin header, or `Sec-Fetch-Site: cross-site`, with its own 403
 *   AccessDenied (its guard against web pages driving a local emulator, with no setting to allow an origin), so the CORS
 *   cases and the clickid module's cross-site case never reach the function. Lambda function URLs on AWS pass them to
 *   the function.
 * - Its function URL doesn't hand the function a single X-Forwarded-Host as the client sent it (a list does arrive), so
 *   trusted-upstream mode's per-site cases see another host and get a 404. Whether Lambda function URLs on AWS pass it
 *   unchanged needs the live test; the Lambda README says how to use another header if not.
 */
const NO_LOCATION = 'no location without CloudFront in front of the function URL';
const CLIENT_IP = "the client IP is the connection's, which the suite can't set";
const NO_LOCATION_OR_CLIENT_IP = `${NO_LOCATION}, and ${CLIENT_IP}`;
const NO_UPSTREAM = "the adapter doesn't support trusted-upstream mode, and refuses SID_UPSTREAM_SECRETS";
const EMULATOR_GEO: Limitation = { reason: NO_LOCATION, failures: NO_GEO_FAILURES };
const EMULATOR_GDPR: Limitation = { reason: NO_LOCATION, failures: GDPR_NOT_FROM_LOCATION_FAILURES };
const EMULATOR_IP: Limitation = { reason: CLIENT_IP, failures: IP_FAILURES };
const EMULATOR_EC: Limitation = { reason: CLIENT_IP, failures: EC_PREFIX_FAILURES };
const EMULATOR_LOOKUP: Limitation = { reason: CLIENT_IP, failures: IP_LOOKUP_FAILURES };
const EMULATOR_GEO_AND_LOOKUP: Limitation = { reason: NO_LOCATION_OR_CLIENT_IP, failures: [...NO_GEO_FAILURES, ...IP_LOOKUP_FAILURES] };
const EMULATOR_X_FORWARDED_HOST: Refusal = {
  reason: "AWS Emulator's function URL doesn't pass on a single X-Forwarded-Host as the client sent it, so the function sees another host, which SID_HOSTS answers with a 404",
  status: 404
};

/** The cases where GDPR follows from the visitor's country, which a target without a location can't pass. */
function gdprByLocation(reason: string): [string, Limitation | Refusal][] {
  const limitation: Limitation = { reason, failures: GDPR_NOT_FROM_LOCATION_FAILURES };
  return [
    ...limited('consent-eu-location.json', limitation, [
      'an EU visitor without a TC string gets no ID cookies',
      "an EU visitor's existing ID cookies are deleted without a TC string",
      'a UK visitor without a TC string gets no ID cookies',
      'a Norwegian visitor without a TC string gets no ID cookies',
      'a visitor in Turkey without a TC string gets no ID cookies',
      "a UK visitor's existing ID cookies are deleted without a TC string",
      "a visitor in Turkey's existing ID cookies are deleted without a TC string"
    ]),
    ...limited('consent-no-tcf.json', limitation, ['GDPR applies from the location without a TC string: nothing is set, as in every build']),
    ...limited('module-ec-gdpr.json', limitation, [
      'a UK visitor without a TC string gets no EC and no SharedID',
      'a Norwegian visitor without a TC string gets no EC or SharedID, and an existing ts-ec is kept',
      'a visitor in Turkey without a TC string gets no EC or SharedID'
    ])
  ];
}

/**
 * Lambda@Edge on viewer-request: CloudFront adds its location headers only after the viewer request, so there is none,
 * and the conformance stand-in leaves GDPR without a location to the client (gdprWithoutLocation `client`; the default,
 * `applies`, is unit-tested). The cases where GDPR follows from the country can't pass, and the adapter refuses the
 * geo module (every request is a 500), so every file that turns it on is listed as refused.
 */
const VIEWER_NO_LOCATION = 'no location in a viewer-request function: CloudFront adds its location headers after the viewer request';
const VIEWER_NO_GEO = "the geo module needs the visitor's location, which a viewer-request function doesn't have: the adapter refuses it";

/**
 * The encrypted-ip cases that encrypt (every other one sends nothing, or fails before encrypting), which a runtime
 * without Web Crypto X25519 can't pass (the module reports `error`, with no value), nor a target whose client IP the
 * suite can't set.
 */
function encryptedIpCases(reason: string): [string, Limitation | Refusal][] {
  const limitation: Limitation = { reason, failures: NO_ENCRYPTION_FAILURES };
  return [
    ...limited('module-encrypted-ip.json', limitation, [
      'encrypts an IPv4 address for Google as eip.google, outside ortb2',
      'encrypts an IPv6 address, in RFC 5952 form',
      'encrypts the address with opt-in to precise geolocation'
    ]),
    ...limited('module-encrypted-ip-pbs.json', limitation, [
      'encrypts an IPv4 address for the Prebid Server host, keyed by its name',
      'encrypts an IPv6 address for the Prebid Server host'
    ]),
    ...limited('module-encrypted-ip-both.json', limitation, ['encrypts for every recipient separately']),
    ...limited('module-encrypted-ip-missing-key.json', limitation, ['leaves out the recipients without a key, and reports stale']),
    ...limited('module-encrypted-ip-stale.json', limitation, ['sends no value for a key over 24 hours old, marks one ahead of the clock stale, and reports stale'])
  ];
}
const NO_X25519 = "the runtime's Web Crypto has no X25519, which HPKE needs";

/**
 * Forwarding modules (tag-gateway), and modules that send requests from run (id5, intentiq): adapters whose platform
 * doesn't send requests to other hosts refuse one in SID_MODULES (no `forwardFetch`: every request the adapter answers
 * is a 500), so their files are listed as refused. A platform that routes only the base path to the adapter (Azure's
 * route template, `routesBasePathOnly`) answers the module's own paths with its 404 instead: those cases are listed
 * with that, except the ones that expect it.
 */
const NO_FORWARDING = "the adapter doesn't support forwarding modules, and refuses one in SID_MODULES";
const FORWARDING_FILES = ['module-tag-gateway.json', 'module-tag-gateway-gpc-anonymous.json', 'module-tag-gateway-invalid-config.json', 'module-tag-gateway-dot-segment.json', 'module-id5.json', 'module-intentiq.json', 'module-gcm-tag-gateway.json', 'module-gcm-vendors.json'];
const BASE_PATH_ROUTE = "the platform routes only the base path to the function, and answers the module's own paths with its 404";
function forwardingFiles(reason: string, routesBasePathOnly = false): [string, Refusal][] {
  if (!routesBasePathOnly) return refused(reason, FORWARDING_FILES);
  return FORWARDING_FILES.flatMap(file => {
    const parsed = JSON.parse(readFileSync(join(ROOT, 'conformance/cases', file), 'utf8')) as { readonly cases: readonly { readonly name: string; readonly request: { readonly path: string }; readonly expect: { readonly status: number } }[] };
    return parsed.cases.flatMap((testCase): [string, Refusal][] => {
      if (/^\/_sid(?:[/?]|$)/.test(testCase.request.path)) return [[`${file}#${testCase.name}`, { reason, status: 500 }]];
      return testCase.expect.status === 404 ? [] : [[`${file}#${testCase.name}`, { reason: BASE_PATH_ROUTE, status: 404 }]];
    });
  });
}
/**
 * The function runs inside AWS Emulator, outside the suite's processes, so the upstream stand-in can't answer its
 * forwarding requests, and aws-emulator.ts refuses them rather than let them reach the internet: the tag-gateway cases
 * that reach the gateway get the module's 502 (`x-sharedid-forwarding: error`, a plain-text body), and the id5 and
 * intentiq modules report `empty`, with no EID and no cache cookie; the blocked tag-gateway cases don't fail. The lambda
 * target passes them.
 */
const NO_STAND_IN = "the function runs inside AWS Emulator, where the suite's stand-in for forwarding requests can't answer them";
const NO_STAND_IN_OR_CLIENT_IP = `${NO_STAND_IN}, and ${CLIENT_IP}`;
const GATEWAY_ERROR: Limitation = {
  reason: NO_STAND_IN,
  failures: [
    /^status 502, expected \d+$/,
    /^header x-sharedid-forwarding: "error", expected "[^"]+"$/,
    /^header content-type: "text\/plain; charset=utf-8", expected "[^"]+"$/,
    /^header cache-control: "no-store", expected "[^"]+"$/,
    /^header location: null, expected "[^"]+"$/,
    /^body is not JSON$/,
    /^body is 11 bytes, expected \d+$/
  ]
};
const VENDOR_UNREACHED: Limitation = {
  reason: NO_STAND_IN_OR_CLIENT_IP,
  failures: [
    /^json eids: \[\{"source":"pubcid\.org","uids":\[[^\]]*\]\}\], expected /,
    /^json ext\.modules\.(?:id5|intentiq)\.status: "empty", expected "ok"$/,
    /^header x-sharedid-modules: "(id5|intentiq)=empty", expected "\1=ok"$/,
    /^cookie sid_(?:id5_173|intentiq) was not set$/
  ]
};
/**
 * AWS Emulator's function URL hands the function the Cookie header both in `cookies` and in `headers`; on AWS it's only in
 * `cookies`. The adapter joins the two, as payload format 2.0 needs, so the function sees each cookie twice, and the
 * reflect module, taking them for a host-only copy next to a domain one, deletes the host-only copy as well: an extra
 * host-only Set-Cookie for each.
 */
const COOKIES_TWICE: Limitation = {
  reason: "AWS Emulator's function URL passes the Cookie header in headers as well as cookies, so the function sees each cookie twice",
  failures: [/^unexpected cookies: [\w-]+ \(host-only\)(?:, [\w-]+ \(host-only\))*$/]
};

const LIMITATIONS: Readonly<Partial<Record<TargetName, Limitations>>> = {
  'lambda-aws-emulator': limitations([
    ...limited('module-tag-gateway.json', GATEWAY_ERROR, [
      "forwards a measurement hit to the tag's gateway host, with the client IP and location from the platform and only Google's cookies",
      'forwards an IPv6 client address in full',
      'forwards a POST hit as a POST',
      'serves the tag script, cacheable by the browser only',
      "passes the gateway's health check through, uncached",
      "returns the gateway's redirect rather than following it",
      'forwards the client IP and precise location with consent to purposes 1 and 7 and Special Feature 1',
      "reads the TC string from the CMP's cookie, as a gateway request carries it",
      'forwards without the client IP or precise location when the TC string has no opt-in to precise geolocation',
      'forwards without the client IP or precise location with a US privacy opt-out of sale'
    ]),
    ...limited('module-tag-gateway.json', { ...GATEWAY_ERROR, reason: `${NO_LOCATION}, so GDPR doesn't block the hit, and ${NO_STAND_IN}` }, ['forwards nothing for an EU visitor without a TC string']),
    ...limited('module-tag-gateway-gpc-anonymous.json', GATEWAY_ERROR, [
      'forwards a hit with Global Privacy Control anonymously: no client IP or location',
      'serves the tag script with Global Privacy Control',
      'forwards the client IP and location as usual without Global Privacy Control'
    ]),
    // The id5 module asks ID5 only from a routable client IP, and there the client IP is the loopback address.
    ...limited('module-id5.json', VENDOR_UNREACHED, [
      'fetches the ID5 ID with the client IP, user agent and SharedID, returns it in eids and caches it',
      'fetches it on /sync too, where only the cache cookie is set',
      "fetches it where GDPR applies with ID5's vendor consent, purposes 1 and 2, and Special Feature 1"
    ]),
    // So does the intentiq module.
    ...limited('module-intentiq.json', VENDOR_UNREACHED, [
      'fetches the IntentIQ IDs with the client IP, user agent, site and SharedID, returns them in eids and caches them',
      'fetches them on /sync too, where only the cache cookie is set',
      "fetches them where GDPR applies with IntentIQ's vendor consent, sending the TC string in the gdpr-consent header",
      "keeps IntentIQ's opt-out: no IntentIQ EID, and the opt-out cached",
      'caches an answer without IDs for its TTL, and returns no IntentIQ EID'
    ]),
    ...encryptedIpCases(CLIENT_IP),
    // the module is off here, but the case shows the ip module's ortb2.device.ip for its fixture client IP
    ...limited('module-encrypted-ip-off.json', EMULATOR_IP, ['adds no eip field unless listed in SID_MODULES']),
    ...gdprByLocation(NO_LOCATION),
    ...limited('module-geo.json', EMULATOR_GEO, [
      'returns the location as device.geo, precise fields included',
      'strips the country prefix from the region and leaves out unknown fields',
      'ignores invalid coordinates and an unknown time zone',
      'sends only coarse fields with Global Privacy Control',
      'sends only coarse fields for a COPPA request',
      'sends only coarse fields with a US privacy opt-out of sale',
      'sends only coarse fields when GDPR applies and there is no TC string',
      'sends only coarse fields without opt-in to precise geolocation',
      'sends only coarse fields with an invalid TC string',
      'sends the precise fields with opt-in to precise geolocation'
    ]),
    ...limited('module-geo-coarse.json', EMULATOR_GEO, [
      'sends only the coarse fields',
      'sends only the coarse fields even with opt-in to precise geolocation'
    ]),
    ...limited('module-ip.json', EMULATOR_IP, [
      'adds an IPv4 client address as device.ip',
      'adds an IPv6 client address as device.ipv6, in RFC 5952 form',
      'sends the full address with opt-in to precise geolocation'
    ]),
    ...limited('module-gcm-ip.json', EMULATOR_IP, ['sends the address when Google Consent Mode denies only ad_storage, analytics_storage or ad_personalization']),
    ...limited('module-ec.json', EMULATOR_EC, [
      'mints ts-ec from an IPv4 address',
      "mints ts-ec from an IPv6 address's /64",
      'mints the same prefix for an IPv6 address in 2001:db8:abcd:1::/64',
      'mints the same prefix for another interface ID in the same /64',
      "mints ts-ec on /sync (Prebid.js's pixelUrl call), with the pixel response otherwise unchanged"
    ]),

    ...limited('module-dbip.json', EMULATOR_LOOKUP, [
      'fills in the country for an IPv4 address when the CDN has none',
      'fills in the country for an IPv6 address',
      'sends the country with Global Privacy Control and for a COPPA request'
    ]),
    ...limited('module-dbip.json', EMULATOR_GEO, ["leaves the CDN's country alone"]),
    ...limited('module-dbip.json', EMULATOR_GEO_AND_LOOKUP, ["fills in the country when the CDN's has no alpha-3 code (Tor, T1)"]),
    ...limited('module-dbip-replace.json', EMULATOR_GEO_AND_LOOKUP, ["replaces the CDN's country, keeping geo's other fields"]),
    ...limited('module-data-stale.json', EMULATOR_LOOKUP, [
      'keeps the last valid country and reports stale data for IPv4',
      'keeps the last valid country and reports stale data for IPv6 with denied storage'
    ]),
    ...limited('module-maxmind.json', EMULATOR_LOOKUP, [
      'fills in the country, with ipservice 3, when the CDN has none',
      'fills in the country for an IPv6 address',
      'sends the country with Global Privacy Control and for a COPPA request'
    ]),
    ...limited('module-maxmind.json', EMULATOR_GEO, ["leaves the CDN's country alone, with no ipservice"]),
    ...limited('module-maxmind-replace.json', EMULATOR_GEO_AND_LOOKUP, ["replaces the CDN's country, keeping geo's other fields"]),
    ...limited('module-ip2location.json', EMULATOR_LOOKUP, [
      'fills in the country, with ipservice 1, and sends the proxy signal',
      'does the same for an IPv6 address',
      'sends a public proxy on its own',
      'keeps the most specific proxy kind',
      'sends only the traffic signal when the country has no alpha-3 code',
      'sends the country with Global Privacy Control and for a COPPA request'
    ]),
    ...limited('module-ip2location.json', EMULATOR_GEO_AND_LOOKUP, ["leaves the CDN's country alone, and still sends the proxy signal"]),
    ...limited('module-ip2location-replace.json', EMULATOR_GEO_AND_LOOKUP, ["replaces the CDN's country, keeping geo's other fields, and sends the proxy signal"]),
    ...limited('routes.json', { reason: 'AWS Emulator refuses requests with an Origin header before they reach the function, with its own 403', status: 403 }, [
      'v1 allows credentialed CORS from a configured origin',
      'v1 sends no CORS headers for other origins',
      'v1 answers a CORS preflight from a configured origin'
    ]),
    ...limited('module-clickid.json', { reason: 'AWS Emulator refuses requests with Sec-Fetch-Site: cross-site before they reach the function, with its own 403', status: 403 }, [
      'ignores the url parameter on a request from another site (Sec-Fetch-Site: cross-site), even naming an allowed host'
    ]),
    ...limited('trusted-upstream.json', EMULATOR_X_FORWARDED_HOST, [
      "the forwarded country decides GDPR, not the CDN edge's (a US visitor through an EU edge gets the ID)",
      'an EU visitor through a US edge gets no ID cookies without a TC string',
      'a UK visitor (outside the EU, where GDPR applies) through a US edge gets no ID cookies without a TC string',
      "the payload has the forwarded IPv4 address and location, not the edge's",
      'the payload has a forwarded IPv6 address, with the rotated secret',
      "no forwarded client IP means none, not the edge's",
      "the forwarded host picks another publisher's settings and cookie domain"
    ]),
    ...limited('cookie-domain-auto-upstream.json', EMULATOR_X_FORWARDED_HOST, [
      'a parent of the forwarded site',
      'the forwarded site itself',
      'another publisher through the same deployment gets its own domain',
      'a parent two levels up, under a two-label public suffix',
      'upper case and a trailing dot are normalized',
      "another publisher's domain is host-only",
      'a suffix that is not at a label boundary is host-only',
      "the endpoint's own host is not the site: its domain is host-only",
      'without cookie_domain, host-only',
      "a site's fixed domain wins over the deployment's auto",
      'a module cookie on "domain": "auto" follows cookie_domain',
      'opt-out deletes the ID cookies on the site and every domain above it',
      "with the revocation marker and no cookie_domain, the new ID is host-only and old copies on the site's domains are deleted",
      "with the revocation marker and no cookie_domain, the reflect module's keeper is deleted on the site's domains before it's rewritten host-only with the present value"
    ]),
    ...limited('module-reflect-keeper.json', COOKIES_TWICE, [
      'saves present cookies in the keeper, {_ga, _gcl_au} in configured order, and refreshes them',
      'restores missing _ga and _gcl_aw from a keeper of {_ga, _gcl_aw, _gcl_au}; the present _gcl_au wins and is saved',
      'overwrites a malformed keeper with {_ga}',
      'restores missing _ga and _gcl_au from a keeper of {_ga, _gcl_au} on /sync, and refreshes the keeper'
    ]),
    ...limited('module-reflect-per-cookie.json', COOKIES_TWICE, [
      'backs each restore cookie up in its own HttpOnly backup, and sets no keeper',
      "restores a missing cookie from its backup, on Prebid.js's sync call"
    ]),
    ...limited('module-reflect-prefer.json', COOKIES_TWICE, [
      'older: restores the saved _ga and _gcl_au (1700000000) over re-minted ones (1750000000), and keeps {_ga, _gcl_au}',
      'older: present values older than the saved ones win and replace them with {_ga, _gcl_au}',
      "older: on equal times the browser's _ga wins over the saved GA1.2 one, and {_ga} is kept",
      "older: a present _ga with a far-future time doesn't parse, so it wins as with browser, and {_ga: far-future} is kept",
      "older: a present _ga that doesn't parse wins as with browser, and {_ga: GA1.1.custom} is kept",
      'older with format ga: restores the saved site_ga over a re-minted one, and keeps {site_ga}',
      'backup: restores the saved uid1 byte for byte over the present one, restores the missing _ga, and keeps {_ga, uid1}',
      'backup: with nothing saved, the present uid1 is reflected and {uid1} is kept'
    ]),
    ...limited('module-reflect.json', COOKIES_TWICE, [
      'reflects uid1 byte for byte with Domain=.example.com and a new Max-Age',
      "reflects on /sync (Prebid.js's pixelUrl call), with the pixel response otherwise unchanged"
    ]),
    ...limited('module-sync-modules-none.json', COOKIES_TWICE, [
      'still reflects on /v1'
    ]),
    ...limited('module-sync-modules.json', COOKIES_TWICE, [
      'runs reflect on /sync and reports geo, which runs on /v1 only, as skipped, in SID_MODULES order'
    ]),
    ...limited('forwarded-headers-untrusted.json', EMULATOR_GDPR, ["a forged country doesn't override the platform's EU country"]),
    ...limited('forwarded-headers-untrusted.json', EMULATOR_GEO, ["the payload has the platform's location, not the forged one"])
  ]),
  // Trusted-upstream mode is refused on these adapters (SID_UPSTREAM_SECRETS is a configuration error, so every request
  // gets a 500); see their READMEs.
  'lambda-edge': limitations([...refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json']), ...forwardingFiles(NO_FORWARDING)]),
  'lambda-edge-viewer': limitations([
    ...gdprByLocation(VIEWER_NO_LOCATION),
    ...refused(VIEWER_NO_GEO, ['forwarded-headers-untrusted.json', 'module-dbip.json', 'module-dbip-replace.json', 'module-geo.json', 'module-geo-coarse.json', 'module-geo-invalid-config.json', 'module-ip2location.json', 'module-ip2location-replace.json', 'module-maxmind.json', 'module-maxmind-replace.json', 'module-sync-modules.json']),
    ...refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json']),
    ...forwardingFiles(NO_FORWARDING)
  ]),
  vercel: limitations(refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json'])),
  // Azure's route template sends only the base path to the function: the stand-in answers other paths with its own 404.
  azure: limitations([...refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json']), ...forwardingFiles(NO_FORWARDING, true)]),
  gcp: limitations(refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json'])),
  akamai: limitations([...refused(NO_UPSTREAM, ['trusted-upstream.json', 'cookie-domain-auto-upstream.json']), ...encryptedIpCases(NO_X25519), ...forwardingFiles(NO_FORWARDING)]),
  fastly: limitations([...encryptedIpCases(NO_X25519), ...forwardingFiles(NO_FORWARDING)])
};

/** The known limitations of `target`'s platform; see `RunningTarget.limitations`. */
export function targetLimitations(target: TargetName): Limitations {
  return LIMITATIONS[target] ?? NO_LIMITATIONS;
}

/** The environment without SID_* settings, so only the case file's reach a target that's given the environment. */
function withoutSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('SID_')));
}

/** The custom request headers the Google Cloud stand-in's load balancer adds, by location field. */
const GCP_LOCATION_HEADERS: Readonly<Record<string, string>> = {
  country: 'x-client-region',
  region: 'x-client-region-subdivision',
  city: 'x-client-city',
  latLong: 'x-client-city-lat-long'
};

/** The Front Door profile ID the Azure stand-in sends as X-Azure-FDID, and the function app accepts. */
const AZURE_FRONT_DOOR_ID = '0f1e2d3c-4b5a-4978-8a7b-6c5d4e3f2a1b';

/** The headers the Azure stand-in's "rule set" adds, by location field (SID_LOCATION_HEADERS). */
const AZURE_LOCATION_HEADERS: Readonly<Record<string, string>> = {
  country: 'x-sid-country',
  regionCode: 'x-sid-region',
  city: 'x-sid-city',
  postalCode: 'x-sid-postal-code',
  metroCode: 'x-sid-metro-code',
  latitude: 'x-sid-latitude',
  longitude: 'x-sid-longitude',
  timezone: 'x-sid-timezone',
  continent: 'x-sid-continent'
};

/**
 * Starts a target configured with `config` (SID_* environment variables) and built with `build`. With `bowser`, the
 * Worker runs its Bowser entry point (src/bowser.ts), and the Lambda, Vercel, Azure, Google Cloud, Akamai and Fastly targets load
 * the bundles `npm run conformance:lambda`, `conformance:vercel`, `conformance:azure`, `conformance:gcp`,
 * `conformance:akamai` and `conformance:fastly` build into deploy-bowser/. The Node.js
 * server always has Bowser. `requests` are the case file's request headers: the Fastly target seeds Viceroy's
 * geolocation entries from them, so Viceroy needn't restart for each new location.
 */
export async function startTarget(
  target: TargetName,
  caseConfig: Readonly<Record<string, string>>,
  build: readonly BuildOption[] = [],
  requests: readonly Readonly<Record<string, string>>[] = []
): Promise<RunningTarget> {
  // Every deployment must set SID_COOKIE_DOMAIN. The targets answer on 127.0.0.1, where cookies are host-only, so that's
  // the default here; a case sets a domain to test one, or "" to test the error for a missing one.
  const config: Readonly<Record<string, string>> = { SID_COOKIE_DOMAIN: 'host-only', ...caseConfig };
  const bowser = build.includes('bowser');
  // With vendor-modules, every opt-in module (packages/vendor-modules/, and opt-in project modules such as cmp) is
  // added to the built-in ones, as a deployer adds
  // them: the bundled targets load deploy-vendor/ (built by the root conformance:* scripts), the Node.js server gets
  // SID_MODULE_PACKAGES, and the Worker a generated entry point (scripts/module-list.mjs).
  const vendor = build.includes('vendor-modules');
  // With no-tcf, core's TCF decoder is left out (NO_TCF in core's consent.ts): the bundled targets load deploy-no-tcf/
  // (built --no-tcf by the root conformance:* scripts), the Worker gets the define, and the Node.js server, which runs
  // core unbundled, sets the flag before it loads (no-tcf.ts), so the same check in core takes the same branch.
  const noTcf = build.includes('no-tcf');
  const bundle = bowser ? 'deploy-bowser' : vendor ? 'deploy-vendor' : noTcf ? 'deploy-no-tcf' : 'deploy';
  const moduleList = (...args: string[]): string => execFileSync(process.execPath, [join(ROOT, 'scripts/module-list.mjs'), ...args], { encoding: 'utf8', cwd: join(ROOT, 'packages/adapters/cloudflare') }).trim();
  const vendorPackages = vendor ? { SID_MODULE_PACKAGES: moduleList('--print-vendor-modules') } : {};
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  if (target === 'docker') {
    // The server's container image behind a real nginx configured as the README says (docker-nginx.ts), with a relay
    // that sends each request from the case's client IP, since nginx overwrites X-Forwarded-For. The image runs core
    // unbundled with every opt-in module, as the Node.js target does: SID_MODULE_PACKAGES for vendor-modules, and the
    // no-tcf preload. Plain http on a local address, so cookies aren't Secure.
    // With id5 or intentiq, the vendor's stub runs as a container next to the server's, which sends its requests there.
    const { stop, vendorStubs } = await startDockerTarget({
      port,
      env: { ...vendorPackages, ...config },
      image: process.env['SID_DOCKER_IMAGE'] ?? 'sharedid-edge-node:conformance',
      conformanceDir: join(ROOT, 'conformance'),
      preload: ['upstream-preload.js', ...(noTcf ? ['no-tcf.js'] : [])],
      vendorStubs: stubbedVendors(config)
    });
    return { baseUrl, publicOrigin: caseConfig['SID_PUBLIC_ORIGIN'] ?? baseUrl, stop, requestHeaders: headers => ({ ...headers }), unavailable: UNAVAILABLE[target], limitations: targetLimitations(target), vendorStubs };
  }
  if (target === 'fastly') {
    // The real Compute package (deploy*/main.wasm) in Viceroy, Fastly's local runtime, behind a relay that sends each
    // request from the case's client IP and gives that address the case's location (fastly-viceroy.ts). It runs in
    // this process. Viceroy keeps the request's Host, so the adapter sees the URL the runner calls: plain http on a
    // local address, so cookies aren't Secure, as for the other local targets.
    const stop = await startFastlyTarget({
      port,
      config,
      viceroy: process.env['VICEROY'] ?? 'viceroy',
      wasm: join(ROOT, 'packages/adapters/fastly', bundle, 'main.wasm'),
      requests
    });
    return { baseUrl, publicOrigin: caseConfig['SID_PUBLIC_ORIGIN'] ?? baseUrl, stop, requestHeaders: headers => ({ ...headers }), unavailable: UNAVAILABLE[target], limitations: targetLimitations(target) };
  }
  let child: ChildProcess;
  // Processes the target needs besides `child`, stopped with it.
  const upstreams: { readonly child: ChildProcess; readonly url: string }[] = [];
  // The Node.js target with id5 or intentiq: the vendor's stub as its own process, which the server sends its requests to.
  const vendorStubs: Record<string, string> = {};
  const stubEnv: Record<string, string> = {};
  if (target === 'node') {
    for (const vendor of stubbedVendors(config)) {
      const stubPort = await freePort();
      const url = `http://127.0.0.1:${String(stubPort)}`;
      upstreams.push({ url, child: spawn(process.execPath, [join(ROOT, 'conformance/dist', vendor.script), String(stubPort)], { stdio: ['ignore', 'ignore', 'inherit'] }) });
      vendorStubs[vendor.module] = url;
      stubEnv[vendor.env] = url;
    }
    child = spawn(process.execPath, [...STAND_IN, ...(noTcf ? ['--import', pathToFileURL(join(ROOT, 'conformance/dist/no-tcf.js')).href] : []), join(ROOT, 'packages/adapters/node/dist/cli.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), HOST: '127.0.0.1', ...vendorPackages, ...config, ...stubEnv },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'lambda') {
    // The bundled Lambda handler behind a local CloudFront and function URL stand-in (lambda-emulator.ts). The
    // public origin is the emulator's own http URL, so cookies aren't Secure, as for the other local targets.
    child = spawn(process.execPath, [...STAND_IN, join(ROOT, 'conformance/dist/lambda-emulator.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), SID_PUBLIC_ORIGIN: baseUrl, CONFORMANCE_LAMBDA_BUNDLE: bundle, ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'lambda-aws-emulator') {
    // The bundled Lambda handler deployed to AWS Emulator, which must already be running, behind its function URL
    // (aws-emulator.ts deploys it and relays plain http to the function URL). The public origin is the relay's http URL,
    // so cookies aren't Secure, as for the other local targets. The environment passes on what the AWS CLI needs (its
    // HOME and PATH); aws-emulator.ts replaces anything AWS_* with the emulator's own files.
    child = spawn(process.execPath, [join(ROOT, 'conformance/dist/aws-emulator.js')], {
      env: { ...withoutSettings(process.env), PORT: String(port), SID_PUBLIC_ORIGIN: baseUrl, CONFORMANCE_LAMBDA_BUNDLE: bundle, ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'lambda-edge' || target === 'lambda-edge-viewer') {
    // The Lambda@Edge bundle (built --unbaked: the settings come from the stand-in) behind a local stand-in for
    // CloudFront (lambda-edge-emulator.ts) that sends origin-request or viewer-request events. The viewer's Host
    // reaches the function, and with origin-request so does CloudFront-Forwarded-Proto (http), so it sees the URL the
    // runner calls. A viewer-request function runs before CloudFront adds that header, and takes https (the behaviour
    // redirects http), so it gets the runner's URL as SID_PUBLIC_ORIGIN, as the Lambda target does. Either way cookies
    // aren't Secure, as for the other local targets.
    child = spawn(process.execPath, [...STAND_IN, join(ROOT, 'conformance/dist/lambda-edge-emulator.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), CONFORMANCE_LAMBDA_EDGE_BUNDLE: bundle.replace('deploy', 'deploy-edge'), CONFORMANCE_LAMBDA_EDGE_EVENT: target === 'lambda-edge' ? 'origin-request' : 'viewer-request', ...(target === 'lambda-edge-viewer' ? { SID_PUBLIC_ORIGIN: baseUrl } : {}), ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'vercel') {
    // The bundled Vercel adapter behind a local stand-in for Vercel's proxy (vercel-emulator.ts), which sets the
    // x-real-ip and x-vercel-ip-* headers. Plain http, so cookies aren't Secure, as for the other local targets.
    child = spawn(process.execPath, [...STAND_IN, join(ROOT, 'conformance/dist/vercel-emulator.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), SID_PUBLIC_ORIGIN: baseUrl, CONFORMANCE_VERCEL_BUNDLE: bundle, ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'azure') {
    // The bundled function app behind a local stand-in for Front Door and the Functions host (azure-emulator.ts). The
    // handler checks X-Azure-FDID against a fixed profile ID the stand-in sends, and reads every location field from
    // the headers a Front Door rule set would add. Plain http, so cookies aren't Secure, as for the other targets.
    child = spawn(process.execPath, [...STAND_IN, join(ROOT, 'conformance/dist/azure-emulator.js')], {
      env: {
        PATH: process.env['PATH'] ?? '',
        PORT: String(port),
        SID_PUBLIC_ORIGIN: baseUrl,
        CONFORMANCE_AZURE_BUNDLE: bundle,
        AZURE_FRONT_DOOR_ID: AZURE_FRONT_DOOR_ID,
        SID_FRONT_DOOR_ID: AZURE_FRONT_DOOR_ID,
        SID_LOCATION_HEADERS: JSON.stringify(AZURE_LOCATION_HEADERS),
        ...config
      },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'akamai') {
    // The bundled EdgeWorker in a V8 context of its own, behind a local stand-in for EdgeWorkers (akamai-emulator.ts)
    // that calls its responseProvider with the request object, EdgeScape's location and the PMUSER_SID_* variables.
    // node:vm's SourceTextModule needs --experimental-vm-modules. Plain http, so cookies aren't Secure.
    child = spawn(process.execPath, [...STAND_IN, '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', join(ROOT, 'conformance/dist/akamai-emulator.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), SID_PUBLIC_ORIGIN: baseUrl, CONFORMANCE_AKAMAI_BUNDLE: bundle, ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else if (target === 'gcp') {
    // The real Functions Framework running the bundled function from its deploy/ directory, as Cloud Run functions
    // does, behind a local stand-in for the external Application Load Balancer (gcp-emulator.ts) that appends to
    // X-Forwarded-For and adds the location as custom request headers. Plain http, so cookies aren't Secure.
    const functionPort = await freePort();
    const location = JSON.stringify(GCP_LOCATION_HEADERS);
    const framework = join(ROOT, 'node_modules/@google-cloud/functions-framework/build/src/main.js');
    upstreams.push({
      url: `http://127.0.0.1:${String(functionPort)}`,
      child: spawn(process.execPath, [...STAND_IN, framework, '--target=sharedidEdge', `--source=${join(ROOT, 'packages/adapters/gcp-functions', bundle)}`, `--port=${String(functionPort)}`], {
        env: { PATH: process.env['PATH'] ?? '', SID_PUBLIC_ORIGIN: baseUrl, SID_LOCATION_HEADERS: location, ...config },
        stdio: ['ignore', 'ignore', 'inherit']
      })
    });
    child = spawn(process.execPath, [...STAND_IN, join(ROOT, 'conformance/dist/gcp-emulator.js')], {
      env: { PATH: process.env['PATH'] ?? '', PORT: String(port), UPSTREAM_PORT: String(functionPort), SID_LOCATION_HEADERS: location, ...config },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } else {
    // `wrangler dev` runs the worker in workerd, the Workers runtime, locally; no Cloudflare account needed.
    const vars = Object.entries(config).flatMap(([key, value]) => ['--var', `${key}:${value}`]);
    // The Bowser build is its own entry point, src/bowser.ts, as in the Worker's dev:bowser and deploy:bowser scripts.
    if (vendor) moduleList('.sharedid-modules', '--worker', '--vendor-modules');
    const entry = [standInWorker(bowser ? 'src/bowser.ts' : vendor ? '.sharedid-modules/worker.ts' : 'src/index.ts')];
    // Resolved from the Worker's package, which depends on wrangler: npm may install it there rather than hoist it to
    // the root node_modules.
    const wrangler = join(dirname(createRequire(join(ROOT, 'packages/adapters/cloudflare/package.json')).resolve('wrangler/package.json')), 'bin/wrangler.js');
    const defines = noTcf ? ['--define', 'globalThis.__SID_NO_TCF__:true'] : [];
    child = spawn(process.execPath, [wrangler, 'dev', '--ip', '127.0.0.1', '--port', String(port), '--log-level', 'error', '--show-interactive-dev-session=false', ...entry, ...defines, ...vars], {
      cwd: join(ROOT, 'packages/adapters/cloudflare'),
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      stdio: ['ignore', 'ignore', 'inherit']
    });
  }
  const stopChild = stopper(child);
  const stopUpstreams = upstreams.map(upstream => stopper(upstream.child));
  const stop = async (): Promise<void> => {
    await Promise.all([stopChild(), ...stopUpstreams.map(stopOne => stopOne())]);
  };
  try {
    for (const upstream of upstreams) await waitUntilUp(upstream.url, upstream.child, 15_000);
    // wrangler dev starts slowly, and the AWS Emulator target deploys a function first.
    await waitUntilUp(baseUrl, child, target === 'wrangler' || target === 'lambda-aws-emulator' ? 60_000 : 15_000);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    baseUrl,
    publicOrigin: target === 'wrangler' ? baseUrl : caseConfig['SID_PUBLIC_ORIGIN'] ?? baseUrl,
    stop,
    requestHeaders: target === 'wrangler' ? asRequestCf : headers => ({ ...headers }),
    unavailable: UNAVAILABLE[target],
    limitations: targetLimitations(target),
    vendorStubs
  };
}
