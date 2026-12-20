// conformance/src/check.ts's runFile: a known platform limitation passes the run only when the case fails as it expects.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runFile } from '../../conformance/src/check.ts';

const FILE = {
  file: 'module-ip.json',
  description: 'the ip module',
  config: {},
  build: [],
  live: true,
  cases: [
    {
      name: 'adds an IPv4 client address as device.ip',
      request: { path: '/_sid/v1' },
      expect: { status: 200, headers: { 'content-type': 'application/json' }, jsonIncludes: { ortb2: { device: { ip: '192.0.2.77' } } } }
    }
  ]
};
const KEY = 'module-ip.json#adds an IPv4 client address as device.ip';
const CLIENT_IP = { reason: "the client IP is the connection's", failures: [/^json ortb2\.device\.ip: "127\.0\.0\.1", expected "192\.0\.2\.77"$/] };

/** Runs FILE against a fetch that answers `response()`, with `limitations`, and returns the result and the TAP lines. */
async function run(t, response, limitations) {
  t.mock.method(globalThis, 'fetch', async () => response());
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  const result = await runFile('http://127.0.0.1', FILE, undefined, { unavailable: [], limitations });
  t.mock.restoreAll();
  return { ...result, lines };
}

const json = (body, init = {}) => () => new globalThis.Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...init });

test('a case that fails only as its limitation expects is a TODO', async t => {
  const result = await run(t, json({ ortb2: { device: { ip: '127.0.0.1' } } }), { cases: { [KEY]: CLIENT_IP }, files: {} });
  assert.deepEqual({ failed: result.failed, limited: result.limited }, { failed: 0, limited: 1 });
  assert.match(result.lines[1], /^not ok - adds an IPv4 client address as device\.ip # TODO known platform limitation: the client IP/);
});

test('an unrelated regression in a limited case fails the run', async t => {
  // The expected client IP failure, and a Content-Type the limitation doesn't explain.
  const result = await run(t, json({ ortb2: { device: { ip: '127.0.0.1' } } }, { headers: { 'content-type': 'text/plain' } }), { cases: { [KEY]: CLIENT_IP }, files: {} });
  assert.deepEqual({ failed: result.failed, limited: result.limited }, { failed: 1, limited: 0 });
  assert.equal(result.lines[1], 'not ok - adds an IPv4 client address as device.ip');
  assert.ok(result.lines.includes('  # unexpected: header content-type: "text/plain", expected "application/json"'));
  assert.ok(result.lines.includes('  # expected: json ortb2.device.ip: "127.0.0.1", expected "192.0.2.77"'));
});

test('a regression in another payload field of a limited case fails the run', async t => {
  const result = await run(t, json({ ortb2: { device: { ip: '127.0.0.1' } } }), {
    cases: { [KEY]: { ...CLIENT_IP, failures: [/^json ortb2\.device\.ipv6: /] } },
    files: {}
  });
  assert.equal(result.failed, 1);
});

test('a limited case that passes fails the run', async t => {
  const result = await run(t, json({ ortb2: { device: { ip: '192.0.2.77' } } }), { cases: { [KEY]: CLIENT_IP }, files: {} });
  assert.deepEqual({ failed: result.failed, limited: result.limited }, { failed: 1, limited: 0 });
  assert.match(result.lines[2], /passes, but is listed as a known limitation/);
});

test("a refused file's cases are TODOs only with the refusal's status", async t => {
  const refused = { cases: {}, files: { 'module-ip.json': { reason: 'the adapter refuses the configuration', status: 500 } } };
  const error = () => new globalThis.Response('configuration error', { status: 500, headers: { 'content-type': 'text/plain' } });
  assert.deepEqual(await run(t, error, refused).then(r => [r.failed, r.limited]), [0, 1]);
  const crash = () => new globalThis.Response('bad gateway', { status: 502 });
  assert.deepEqual(await run(t, crash, refused).then(r => [r.failed, r.limited]), [1, 0]);
  assert.deepEqual(await run(t, json({ ortb2: { device: { ip: '192.0.2.77' } } }), refused).then(r => [r.failed, r.limited]), [1, 0]);
});

test('JSON failures name each payload path that differs', async t => {
  const result = await run(t, json({ ortb2: { device: { ip: '127.0.0.1', ipv6: '::1' } } }), { cases: {}, files: {} });
  assert.deepEqual(result.lines.slice(2), ['  # json ortb2.device.ip: "127.0.0.1", expected "192.0.2.77"']);
});
