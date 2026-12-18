import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCase } from '../../conformance/src/check.ts';

test('JSON patterns match the whole value, including alternations and trailing newlines', async t => {
  let value = 'abc';
  t.mock.method(globalThis, 'fetch', async () => new globalThis.Response(JSON.stringify({ value })));
  const fixture = { name: 'pattern', request: { path: '/_sid' }, expect: { status: 200, jsonPatterns: { value: 'abc|def' } } };
  assert.deepEqual(await runCase('http://localhost', fixture), []);
  value = 'def';
  assert.deepEqual(await runCase('http://localhost', fixture), []);
  value = 'abcdef';
  assert.equal((await runCase('http://localhost', fixture)).length, 1);
  value = 'abc\n';
  assert.equal((await runCase('http://localhost', fixture)).length, 1);
});
