import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { r2Store } from '../src/cloudflare.js';
import { s3Store } from '../src/aws.js';
import { fileStore } from '../src/node.js';
import { sha256 } from '../src/index.js';

describe('conditional manifest writes', () => {
  it('S3: reads the ETag, writes with If-Match or If-None-Match: *, and reports a failed precondition as false', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    const client = new S3Client({ region: 'us-east-1' });
    try {
      const store = s3Store('private-bucket', 'data/', client);
      send.mockImplementationOnce(() => ({ Body: { transformToString: () => Promise.resolve('manifest') }, ETag: '"abc"' }));
      expect(await store.getVersioned?.('list/current.json')).toEqual({ value: 'manifest', version: '"abc"' });
      expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetObjectCommand);
      send.mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
      expect(await store.getVersioned?.('list/current.json')).toBeUndefined();
      send.mockImplementationOnce(() => ({ Body: { transformToString: () => Promise.resolve('manifest') } }));
      await expect(store.getVersioned?.('list/current.json')).rejects.toThrow('no ETag');

      send.mockImplementationOnce(() => ({}));
      expect(await store.putIfVersion?.('list/current.json', 'next', '"abc"')).toBe(true);
      expect(send.mock.lastCall?.[0]).toBeInstanceOf(PutObjectCommand);
      expect(send.mock.lastCall?.[0].input).toMatchObject({ Key: 'data/list/current.json', Body: 'next', IfMatch: '"abc"', CacheControl: 'no-store' });
      expect(send.mock.lastCall?.[0].input).not.toHaveProperty('IfNoneMatch');
      send.mockImplementationOnce(() => ({}));
      expect(await store.putIfVersion?.('list/current.json', 'first', undefined)).toBe(true);
      expect(send.mock.lastCall?.[0].input).toMatchObject({ IfNoneMatch: '*' });
      expect(send.mock.lastCall?.[0].input).not.toHaveProperty('IfMatch');

      send.mockRejectedValueOnce(Object.assign(new Error('changed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }));
      expect(await store.putIfVersion?.('list/current.json', 'stale', '"abc"')).toBe(false);
      send.mockRejectedValueOnce(Object.assign(new Error('conflict'), { name: 'ConditionalRequestConflict', $metadata: { httpStatusCode: 409 } }));
      expect(await store.putIfVersion?.('list/current.json', 'stale', '"abc"')).toBe(false);
      send.mockRejectedValueOnce(Object.assign(new Error('changed'), { name: 'Unknown', $metadata: { httpStatusCode: 412 } }));
      expect(await store.putIfVersion?.('list/current.json', 'stale', '"abc"')).toBe(false);
      send.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
      await expect(store.putIfVersion?.('list/current.json', 'next', '"abc"')).rejects.toThrow('denied');
    } finally { send.mockRestore(); client.destroy(); }
  });

  it('R2: reads the HTTP ETag, sends it as an onlyIf precondition and reports a null put as false', async () => {
    const puts: [string, string, Headers | undefined][] = [];
    let result: unknown = {};
    const store = r2Store({
      get: key => Promise.resolve(key === 'list/current.json' ? { httpEtag: '"abc"', text: () => Promise.resolve('manifest') } : null),
      put: (key, value, options) => { puts.push([key, value, options?.onlyIf]); return Promise.resolve(result); },
      delete: () => Promise.resolve()
    });
    expect(await store.getVersioned?.('list/current.json')).toEqual({ value: 'manifest', version: '"abc"' });
    expect(await store.getVersioned?.('other/current.json')).toBeUndefined();
    expect(await store.putIfVersion?.('list/current.json', 'next', '"abc"')).toBe(true);
    expect(puts[0]?.[2]?.get('If-Match')).toBe('"abc"');
    expect(puts[0]?.[2]?.has('If-None-Match')).toBe(false);
    expect(await store.putIfVersion?.('list/current.json', 'first', undefined)).toBe(true);
    expect(puts[1]?.[2]?.get('If-None-Match')).toBe('*');
    result = null;
    expect(await store.putIfVersion?.('list/current.json', 'stale', '"abc"')).toBe(false);
    await store.put('list/body.json', 'body');
    expect(puts[3]).toEqual(['list/body.json', 'body', undefined]);
  });

  it('files: versions by content hash and lets exactly one of two writes from the same version through', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sharedid-data-cas-'));
    try {
      const store = fileStore(directory);
      const key = 'list/current.json';
      expect(await store.getVersioned?.(key)).toBeUndefined();
      expect(await store.putIfVersion?.(key, 'first', 'not-there')).toBe(false);
      expect(await store.get(key)).toBeUndefined();
      expect(await store.putIfVersion?.(key, 'first', undefined)).toBe(true);
      expect(await store.putIfVersion?.(key, 'again', undefined)).toBe(false);
      const read = await store.getVersioned?.(key);
      expect(read).toEqual({ value: 'first', version: await sha256('first') });
      const results = await Promise.all([store.putIfVersion?.(key, 'a', read?.version), fileStore(directory).putIfVersion?.(key, 'b', read?.version)]);
      expect(results.filter(result => result === true)).toHaveLength(1);
      expect(await store.get(key)).toBe(results[0] === true ? 'a' : 'b');
      await expect(store.putIfVersion?.('../../escape', 'bad', undefined)).rejects.toThrow('Invalid snapshot key');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
