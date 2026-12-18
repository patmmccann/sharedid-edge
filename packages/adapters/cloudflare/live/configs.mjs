/* global process */
// Writes the Wrangler configurations of this project's upstream-operator and Cloudflare for SaaS live tests (README.md,
// The upstream-operator and Cloudflare for SaaS setups) into live/.out/, from the hostnames in the environment. Not for
// deployers. upstream.sh and saas.sh run it; see either for the variables. The Cloudflare live tests workflow
// (.github/workflows/e2e-cloudflare.yml) runs platform.
//
//   node live/configs.mjs upstream       # .out/endpoint.json, .out/forward.json
//   node live/configs.mjs saas           # .out/saas.json, .out/saas-site.json
//   node live/configs.mjs node-upstream  # .out/node-upstream-publisher.json, .out/node-upstream-conformance.json
//   node live/configs.mjs node-upstream-hosts   # prints SID_HOSTS of the Node.js live test's endpoint
//   node live/configs.mjs platform       # .out/platform.json, .out/platform-site.json (the live demo's platform modules)
//   node live/configs.mjs id5            # .out/id5.json, .out/id5-site.json (the live demo's id5 Worker)
//   node live/configs.mjs intentiq       # .out/intentiq.json, .out/intentiq-site.json (the live demo's intentiq Worker)
//   node live/configs.mjs node-upstream-id5        # .out/node-upstream-id5-publisher.json
//   node live/configs.mjs node-upstream-id5-hosts  # prints SID_HOSTS of the Node.js live test's id5 endpoint
// The id5 ones run the id5 vendor module against ID5's real API with partner 173, ID5's test partner: the Cloudflare
// live tests workflow (.github/workflows/e2e-cloudflare.yml) runs id5, and the Node.js upstream one's id5 part
// (packages/adapters/node/live/upstream.sh id5) the other two. The intentiq one runs the intentiq vendor module against
// IntentIQ's real API with IntentIQ's test partner token, which the workflow passes as the Worker's SID_MODULE_SECRETS
// secret (never here, and never in vars), only when the INTENTIQ_PARTNER_TOKEN repository secret is set.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeModuleList, writeWorkerEntry } from '../../../../scripts/module-list.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.out');

function need(name) {
  const value = process.env[name] ?? '';
  if (value === '') throw new Error(`Set ${name}`);
  return value;
}

/**
 * One publisher site's settings, as the Cloudflare e2e environment's (wrangler.jsonc, env.e2e) so the Playwright tests
 * pass against it: no pixel caching, reflect with Prebid.js's Unified ID (pbjs-unifiedid and its consent hash), LiveIntent's _lc2_fpi, Lotame's _cc_id and _ga, and clickid; plus ip and
 * geo, which the live checks read.
 */
function e2eSite(cookieDomain) {
  return {
    SID_COOKIE_DOMAIN: cookieDomain,
    SID_SYNC_CACHE_SECONDS: '0',
    SID_MODULES: 'ip,geo,reflect,clickid',
    SID_MODULE_CONFIG: {
      reflect: {
        cookies: [
          // Prebid.js's Unified ID and its consent hash, host-only, as the User ID module writes them.
          { name: 'pbjs-unifiedid', maxAgeDays: 365, domain: 'host-only', httpOnly: false, restore: true },
          { name: 'pbjs-unifiedid_cst', maxAgeDays: 365, domain: 'host-only', httpOnly: false, restore: true },
          // LiveIntent's first-party ID (LiveConnect writes it on the cookie domain), the saved one winning over a new one.
          { name: '_lc2_fpi', maxAgeDays: 400, httpOnly: false, restore: true, prefer: 'backup' },
          { name: '_lc2_fpi_meta', maxAgeDays: 400, httpOnly: false, restore: true },
          // Lotame's profile ID (the Panorama ID module writes it on the root domain, the cookie domain here).
          { name: '_cc_id', maxAgeDays: 270, httpOnly: false, restore: true },
          { name: '_ga', maxAgeDays: 400, restore: true }
        ]
      }
    }
  };
}

/**
 * e2eSite's settings plus the id5 vendor module, against ID5's real API: partner 173 (ID5's test partner), every
 * browser (no `browsers`), its cache cookie on the cookie domain. Allow 2000 ms for ID5, with the module time limit
 * above it: a first request opens a new TLS connection, and its latency can vary. The module must be in the build too.
 */
function e2eId5Site(cookieDomain) {
  const site = e2eSite(cookieDomain);
  return {
    ...site,
    SID_MODULES: `${site.SID_MODULES},id5`,
    SID_MODULE_TIMEOUT_MS: '2500',
    SID_MODULE_CONFIG: { ...site.SID_MODULE_CONFIG, id5: { partner: 173, timeoutMs: 2000 } }
  };
}

/**
 * e2eSite's settings plus the intentiq vendor module, against IntentIQ's real API, in `region` (INTENTIQ_REGION, `us`
 * by default), its cache cookie on the cookie domain. `timeoutMs` is 2000, as for id5's live deployment (a new TLS
 * connection's latency varies and can exceed the default 300 ms), with the module time limit above it. The partner
 * token isn't a setting: it's the Worker's SID_MODULE_SECRETS secret.
 */
function e2eIntentiqSite(cookieDomain, region) {
  const site = e2eSite(cookieDomain);
  return {
    ...site,
    SID_MODULES: `${site.SID_MODULES},intentiq`,
    SID_MODULE_TIMEOUT_MS: '2500',
    SID_MODULE_CONFIG: { ...site.SID_MODULE_CONFIG, intentiq: { region, timeoutMs: 2000 } }
  };
}

/** The e2e test page as static assets at <prefix>/ in .out/<name>/, so it calls <prefix>/_sid. Returns the folder. */
function pageAt(name, prefix) {
  rmSync(join(out, name), { recursive: true, force: true });
  cpSync(join(here, '../../../../e2e/site/public'), join(out, name, prefix), { recursive: true });
  return `./${name}`;
}

// Every Worker: no workers.dev, no logs, and the date wrangler.jsonc uses.
const common = { compatibility_date: '2026-11-01', workers_dev: false, observability: { enabled: false } };
// The SharedID Edge Worker, from this package's source (relative to .out/).
const sharedIdWorker = { ...common, main: '../../src/index.ts', minify: true };

function write(name, config) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${name}.json`), `${JSON.stringify(config, null, 2)}\n`);
  process.stdout.write(`live/.out/${name}.json\n`);
}

const kind = process.argv[2];
if (kind === 'upstream') {
  const endpoint = need('UO_ENDPOINT_HOST');
  const hosts = { [need('UO_CLOUDFRONT_PUBLISHER_HOST')]: e2eSite(need('UO_CLOUDFRONT_COOKIE_DOMAIN')) };
  const cloudflarePublisher = process.env['UO_CLOUDFLARE_PUBLISHER_HOST'] ?? '';
  // The second publisher, with its own cookie domain: the one Prebid.js writes _pubcid on there.
  if (cloudflarePublisher !== '') hosts[cloudflarePublisher] = e2eSite(need('UO_CLOUDFLARE_COOKIE_DOMAIN'));
  // Optionally a third, on the default settings (host-only cookies), for the conformance suite's default cases.
  const conformancePublisher = process.env['UO_CLOUDFLARE_CONFORMANCE_HOST'] ?? '';
  if (conformancePublisher !== '') hosts[conformancePublisher] = { SID_COOKIE_DOMAIN: 'host-only', SID_MODULES: '' };
  write('endpoint', {
    ...sharedIdWorker,
    name: process.env['UO_ENDPOINT_WORKER'] ?? 'sharedid-saleshouse',
    routes: [{ pattern: endpoint, custom_domain: true }],
    // docs/upstream-operators.md's worked example: trusted upstream (SID_UPSTREAM_SECRETS is a Worker secret), the
    // recipes' header names, and each publisher's site in SID_HOSTS.
    vars: {
      SID_MODULES: 'ip,geo,reflect,clickid',
      SID_CLIENT_IP_HEADER: 'x-sid-client-ip',
      SID_LOCATION_HEADERS: JSON.stringify({ country: 'x-sid-country', regionCode: 'x-sid-region' }),
      SID_HOSTS: JSON.stringify(hosts)
    }
  });
  if (cloudflarePublisher !== '') {
    write('forward', {
      ...common,
      name: process.env['UO_FORWARD_WORKER'] ?? 'sharedid-saleshouse-forward',
      main: '../forward.js',
      routes: [cloudflarePublisher, conformancePublisher]
        .filter(host => host !== '')
        .map(host => ({ pattern: `${host}/_sid/*`, zone_name: need('UO_CLOUDFLARE_PUBLISHER_ZONE') })),
      vars: { SID_ENDPOINT: `https://${endpoint}` }
    });
  }
} else if (kind === 'saas') {
  const zone = need('SAAS_ZONE');
  const listed = need('SAAS_HOSTNAME');
  write('saas', {
    ...sharedIdWorker,
    name: process.env['SAAS_WORKER'] ?? 'sharedid-saas',
    // Every hostname on the SaaS zone, custom hostnames included; the zone's more specific routes still win.
    routes: [{ pattern: '*/_sid/*', zone_name: zone }],
    // Only the listed custom hostname has SharedID Edge; any other gets a 404 (docs/hosting-companies.md).
    vars: { SID_MODULES: 'ip,geo,reflect,clickid', SID_HOSTS: JSON.stringify({ [listed]: e2eSite(need('SAAS_COOKIE_DOMAIN')) }) }
  });
  // The hosted sites: the e2e test page on every custom hostname, as the SaaS customers' pages. The route is */*, as
  // in Cloudflare's "Workers as your fallback origin": a route on one custom hostname (saas.publisher.example/*)
  // would beat */_sid/*, since a route's hostname counts before its path. The zone's own hostnames with routes of
  // their own keep them.
  write('saas-site', {
    ...common,
    name: process.env['SAAS_SITE_WORKER'] ?? 'sharedid-saas-site',
    assets: { directory: '../../../../../e2e/site/public' },
    routes: [{ pattern: '*/*', zone_name: zone }]
  });
} else if (kind === 'node-upstream-hosts') {
  // The Node.js server's live test (packages/adapters/node/live/upstream.sh): SID_HOSTS of its endpoint, printed.
  process.stdout.write(`${JSON.stringify({ [need('NODE_UPSTREAM_SITE')]: e2eSite(need('NODE_UPSTREAM_COOKIE_DOMAIN')) })}\n`);
} else if (kind === 'node-upstream') {
  // The publisher in front of the Node.js server's container on AWS (packages/adapters/node/live/upstream.sh), on a
  // path of a hostname other setups share: forward.js on <site><prefix>/_sid/*, and the e2e test page as static
  // assets at <site><prefix>/, so the page and the endpoint share the hostname. A second forward.js on
  // <site><conformance prefix>/_sid/* sends the conformance suite to the default-settings endpoint.
  const site = need('NODE_UPSTREAM_SITE');
  const zone = need('NODE_UPSTREAM_ZONE');
  const prefix = need('NODE_UPSTREAM_PREFIX');
  const conformancePrefix = need('NODE_UPSTREAM_CONFORMANCE_PREFIX');
  const assets = join(out, 'node-upstream-site');
  rmSync(assets, { recursive: true, force: true });
  cpSync(join(here, '../../../../e2e/site/public'), join(assets, prefix), { recursive: true });
  write('node-upstream-publisher', {
    ...common,
    name: process.env['NODE_UPSTREAM_WORKER'] ?? 'sharedid-node-upstream-publisher',
    main: '../forward.js',
    // Only /_sid/* runs the Worker; the rest of the prefix is the page.
    assets: { directory: './node-upstream-site', run_worker_first: [`${prefix}/_sid/*`] },
    routes: [{ pattern: `${site}${prefix}/*`, zone_name: zone }],
    vars: { SID_ENDPOINT: need('NODE_UPSTREAM_ENDPOINT') }
  });
  write('node-upstream-conformance', {
    ...common,
    name: process.env['NODE_UPSTREAM_CONFORMANCE_WORKER'] ?? 'sharedid-node-upstream-conformance',
    main: '../forward.js',
    routes: [{ pattern: `${site}${conformancePrefix}/_sid/*`, zone_name: zone }],
    vars: { SID_ENDPOINT: need('NODE_UPSTREAM_CONFORMANCE_ENDPOINT') }
  });
} else if (kind === 'platform') {
  // The live demo's platform-modules deployment (.github/workflows/e2e-cloudflare.yml): a second SharedID Edge Worker
  // on <site><prefix>/_sid/*, with the e2e settings plus the modules that read the request (ip, geo, ua and bot, with
  // bot's missingHeaders, and SID_SKIP_BOTS=declared: a client that names itself as a bot gets none from /_sid/v1), and the e2e
  // test page as static assets at <site><prefix>/, so the main e2e environment (wrangler.jsonc, env.e2e) keeps its
  // settings. The more specific route wins: <prefix>/_sid/* over <prefix>/* over the test site's /*.
  const site = need('PLATFORM_SITE');
  const zone = need('PLATFORM_ZONE');
  const prefix = need('PLATFORM_PREFIX');
  const { SID_MODULE_CONFIG: moduleConfig, ...settings } = e2eSite(need('PLATFORM_COOKIE_DOMAIN'));
  // The opt-in encrypted-ip module, with the test key's recipients (scripts/encrypted-ip-test-key.mjs), when the
  // workflow has the ENCRYPTED_IP_TEST_KEY secret: built in through scripts/module-list.mjs's generated entry point.
  const encryptedIp = process.env['ENCRYPTED_IP_CONFIG'] ?? '';
  const withEncryptedIp = encryptedIp === '' ? {} : { 'encrypted-ip': JSON.parse(encryptedIp) };
  write('platform', {
    ...sharedIdWorker,
    ...(encryptedIp === '' ? {} : { main: '../../.sharedid-modules/worker.ts' }),
    name: process.env['PLATFORM_WORKER'] ?? 'sharedid-edge-e2e-platform',
    routes: [{ pattern: `${site}${prefix}/_sid/*`, zone_name: zone }],
    vars: {
      ...settings,
      SID_BASE_PATH: `${prefix}/_sid`,
      SID_MODULES: `ip,geo,ua,bot,reflect,clickid${encryptedIp === '' ? '' : ',encrypted-ip'}`,
      SID_MODULE_CONFIG: JSON.stringify({ ...moduleConfig, bot: { missingHeaders: true }, ...withEncryptedIp }),
      SID_SKIP_BOTS: 'declared',
      // A fresh isolate's first Web Crypto call can take longer than the default 50 ms (encrypted-ip's README).
      SID_MODULE_TIMEOUT_MS: '200'
    }
  });
  const assets = join(out, 'platform-site');
  rmSync(assets, { recursive: true, force: true });
  cpSync(join(here, '../../../../e2e/site/public'), join(assets, prefix), { recursive: true });
  write('platform-site', {
    ...common,
    name: process.env['PLATFORM_SITE_WORKER'] ?? 'sharedid-edge-e2e-platform-site',
    assets: { directory: './platform-site' },
    routes: [{ pattern: `${site}${prefix}/*`, zone_name: zone }]
  });
} else if (kind === 'id5') {
  // The live demo's id5 deployment (.github/workflows/e2e-cloudflare.yml): a SharedID Edge Worker built with the id5
  // vendor module (scripts/module-list.mjs, as the module's README says), on <site><prefix>/_sid/*, and the e2e test
  // page as static assets at <site><prefix>/, so the main e2e environment (wrangler.jsonc, env.e2e) keeps its build
  // and settings. The more specific route wins: <prefix>/_sid/* over <prefix>/* over the test site's /*.
  const site = need('ID5_SITE');
  const zone = need('ID5_ZONE');
  const prefix = need('ID5_PREFIX');
  const modules = join(out, 'id5-modules');
  writeModuleList(modules, { modules: ['@sharedid-edge/module-id5#id5Module'] });
  writeWorkerEntry(modules, join(here, '..'));
  const { SID_MODULE_CONFIG: moduleConfig, ...settings } = e2eId5Site(need('ID5_COOKIE_DOMAIN'));
  write('id5', {
    ...common,
    main: './id5-modules/worker.ts',
    minify: true,
    name: process.env['ID5_WORKER'] ?? 'sharedid-edge-e2e-id5',
    routes: [{ pattern: `${site}${prefix}/_sid/*`, zone_name: zone }],
    vars: { ...settings, SID_BASE_PATH: `${prefix}/_sid`, SID_MODULE_CONFIG: JSON.stringify(moduleConfig) }
  });
  write('id5-site', {
    ...common,
    name: process.env['ID5_SITE_WORKER'] ?? 'sharedid-edge-e2e-id5-site',
    assets: { directory: pageAt('id5-site', prefix) },
    routes: [{ pattern: `${site}${prefix}/*`, zone_name: zone }]
  });
} else if (kind === 'intentiq') {
  // The live demo's intentiq deployment (.github/workflows/e2e-cloudflare.yml), as id5's: a SharedID Edge Worker built
  // with the intentiq vendor module on <site><prefix>/_sid/*, and the e2e test page at <site><prefix>/. The workflow
  // deploys it with --secrets-file, so the partner token is uploaded with the Worker's version and never sits in vars.
  const site = need('INTENTIQ_SITE');
  const zone = need('INTENTIQ_ZONE');
  const prefix = need('INTENTIQ_PREFIX');
  const region = process.env['INTENTIQ_REGION'] || 'us';
  if (!['us', 'eu', 'apac'].includes(region)) throw new Error('INTENTIQ_REGION must be us, eu or apac');
  const modules = join(out, 'intentiq-modules');
  writeModuleList(modules, { modules: ['@sharedid-edge/module-intentiq#intentiqModule'] });
  writeWorkerEntry(modules, join(here, '..'));
  const { SID_MODULE_CONFIG: moduleConfig, ...settings } = e2eIntentiqSite(need('INTENTIQ_COOKIE_DOMAIN'), region);
  write('intentiq', {
    ...common,
    main: './intentiq-modules/worker.ts',
    minify: true,
    name: process.env['INTENTIQ_WORKER'] ?? 'sharedid-edge-e2e-intentiq',
    routes: [{ pattern: `${site}${prefix}/_sid/*`, zone_name: zone }],
    vars: { ...settings, SID_BASE_PATH: `${prefix}/_sid`, SID_MODULE_CONFIG: JSON.stringify(moduleConfig) }
  });
  write('intentiq-site', {
    ...common,
    name: process.env['INTENTIQ_SITE_WORKER'] ?? 'sharedid-edge-e2e-intentiq-site',
    assets: { directory: pageAt('intentiq-site', prefix) },
    routes: [{ pattern: `${site}${prefix}/*`, zone_name: zone }]
  });
} else if (kind === 'node-upstream-id5-hosts') {
  // The Node.js server's id5 live test (packages/adapters/node/live/upstream.sh id5): SID_HOSTS of its endpoint.
  process.stdout.write(`${JSON.stringify({ [need('NODE_UPSTREAM_SITE')]: e2eId5Site(need('NODE_UPSTREAM_COOKIE_DOMAIN')) })}\n`);
} else if (kind === 'node-upstream-id5') {
  // The publisher in front of the Node.js server's id5 endpoint (upstream.sh id5), as node-upstream's: forward.js on
  // <site><id5 prefix>/_sid/*, and the e2e test page at <site><id5 prefix>/.
  const prefix = need('NODE_UPSTREAM_ID5_PREFIX');
  write('node-upstream-id5-publisher', {
    ...common,
    name: process.env['NODE_UPSTREAM_ID5_WORKER'] ?? 'sharedid-node-upstream-id5-publisher',
    main: '../forward.js',
    assets: { directory: pageAt('node-upstream-id5-site', prefix), run_worker_first: [`${prefix}/_sid/*`] },
    routes: [{ pattern: `${need('NODE_UPSTREAM_SITE')}${prefix}/*`, zone_name: need('NODE_UPSTREAM_ZONE') }],
    vars: { SID_ENDPOINT: need('NODE_UPSTREAM_ID5_ENDPOINT') }
  });
} else {
  throw new Error('Usage: node live/configs.mjs upstream|saas|node-upstream|node-upstream-hosts|platform|id5|intentiq|node-upstream-id5|node-upstream-id5-hosts');
}
