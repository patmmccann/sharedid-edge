// Builds the Snippet for common module combinations, with and without the TCF decoder, and prints their sizes as the
// Markdown table in README.md ("What fits in a Snippet"). Run `npm run build` at the repository root first.
//
//   npm run snippet:sizes -w @sharedid-edge/cloudflare
//
// Each combination goes through scripts/build-snippet.mjs, so the sizes are the ones a real build reports (minified,
// before gzip), with `reflect`, `cmp` and `tag-gateway` configured as below.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const BUILD = resolve(import.meta.dirname, 'build-snippet.mjs');
const LIMIT = 32 * 1024;
const MODULE_CONFIG = {
  reflect: { cookies: [{ name: 'uid1', maxAgeDays: 365, domain: 'example.com', restore: true }] },
  cmp: { cookieyes: {} },
  'tag-gateway': { tags: [{ id: 'G-12345', path: '/metrics' }] }
};
const COMBINATIONS = [
  '', 'clickid', 'cmp', 'gpp', 'gcm', 'reflect', 'ua', 'tag-gateway',
  'ip,clickid', 'ip,reflect', 'reflect,clickid', 'ip,geo,bot', 'cmp,reflect', 'gpp,reflect', 'cmp,gpp', 'cmp,gpp,reflect', 'gcm,ua', 'gcm,tag-gateway',
  'reflect,tag-gateway', 'ip,geo,reflect,bot,clickid', 'ip,geo,reflect,bot,ua,clickid', 'ua (Bowser)'
];

const dir = mkdtempSync(join(tmpdir(), 'snippet-sizes-'));
/** The minified size in bytes the build reports, whether or not it fits. */
function size(modules, noTcf) {
  const names = modules.replace(' (Bowser)', '');
  const config = join(dir, 'config.json');
  const moduleConfig = Object.fromEntries(Object.entries(MODULE_CONFIG).filter(([name]) => names.split(',').includes(name)));
  if (modules.endsWith('(Bowser)')) moduleConfig.ua = { parser: 'bowser' };
  writeFileSync(config, JSON.stringify({ SID_COOKIE_DOMAIN: 'example.com', SID_MODULES: names, SID_MODULE_CONFIG: moduleConfig }));
  const run = spawnSync(process.execPath, [BUILD, '--config', config, '--out', join(dir, 'snippet.js'), ...(noTcf ? ['--no-tcf'] : [])], { encoding: 'utf8' });
  const bytes = /\((\d+) bytes\)/.exec(`${run.stdout}${run.stderr}`)?.[1];
  if (bytes === undefined) throw new Error(`no size for "${modules}"${noTcf ? ' --no-tcf' : ''}:\n${run.stdout}${run.stderr}`);
  return Number(bytes);
}
const cell = bytes => `${bytes.toLocaleString('en-US')} (${(bytes / 1024).toFixed(1)} KB): ${bytes <= LIMIT ? `fits, ${(LIMIT - bytes).toLocaleString('en-US')} spare` : `**over** by ${(bytes - LIMIT).toLocaleString('en-US')}`}`;

try {
  console.log('| `SID_MODULES` | With the TCF decoder (the default), bytes | `--no-tcf`, bytes |\n| --- | --- | --- |');
  for (const modules of COMBINATIONS) {
    const label = modules === '' ? 'none (SharedID only)' : `\`${modules.replace(' (Bowser)', '')}\`${modules.endsWith('(Bowser)') ? ' with Bowser' : ''}`;
    console.log(`| ${label} | ${cell(size(modules, false))} | ${cell(size(modules, true))} |`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
