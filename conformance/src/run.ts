import { parseArgs } from 'node:util';
import { loadCaseFiles, type CaseFile } from './cases.js';
import { runFile } from './check.js';
import { startTarget, type TargetName } from './targets.js';

const USAGE = `Usage:
  conformance --target node|docker|wrangler|lambda|lambda-aws-emulator|lambda-edge|lambda-edge-viewer|vercel|azure|gcp|akamai|fastly  start each configuration locally and run every case
  conformance --base-url https://.../_sid                                                        run the default-configuration cases against a deployment, under its base path`;

/**
 * The cases' paths are under the default base path, `/_sid`. A `--base-url` with another base path
 * (`https://www.example.com/node-upstream/_sid`) moves them under it; with `/_sid`, or none, they stay as they are.
 */
function underBasePath(file: CaseFile, baseUrl: string): CaseFile {
  const base = new URL(baseUrl).pathname.replace(/\/+$/, '');
  if (base === '' || base === '/_sid') return file;
  return { ...file, cases: file.cases.map(testCase => ({ ...testCase, request: { ...testCase.request, path: testCase.request.path.replace(/^\/_sid(?=[/?]|$)/, base) } })) };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { target: { type: 'string' }, 'base-url': { type: 'string' } } });
  const files = await loadCaseFiles();
  let failed = 0;
  let limited = 0;
  let total = 0;

  if (values['base-url'] !== undefined) {
    // A deployment has one configuration; run the files that use the defaults, except those a CDN in front answers
    // itself (`live: false`).
    for (const file of files.filter(f => Object.keys(f.config).length === 0 && f.build.length === 0 && f.live)) {
      total += file.cases.length;
      failed += (await runFile(values['base-url'], underBasePath(file, values['base-url']))).failed;
    }
  } else if (values.target === 'node' || values.target === 'docker' || values.target === 'wrangler' || values.target === 'lambda' || values.target === 'lambda-aws-emulator' || values.target === 'lambda-edge' || values.target === 'lambda-edge-viewer' || values.target === 'vercel' || values.target === 'azure' || values.target === 'gcp' || values.target === 'akamai' || values.target === 'fastly') {
    const target: TargetName = values.target;
    for (const file of files) {
      const running = await startTarget(target, file.config, file.build, file.cases.map(testCase => testCase.request.headers ?? {}));
      try {
        total += file.cases.length;
        const result = await runFile(running.baseUrl, file, running.requestHeaders, running);
        failed += result.failed;
        limited += result.limited;
      } finally {
        await running.stop();
      }
    }
  } else {
    console.error(USAGE);
    return 2;
  }

  const known = limited === 0 ? '' : `, and ${String(limited)} failed as known platform limitations (TODO)`;
  console.log(`\n${String(total - failed - limited)}/${String(total)} cases passed${known}`);
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
