import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { refreshData, SnapshotCache, type SnapshotStore, type UpdateSource } from '@sharedid-edge/data-updates';
import { kvStore, r2Store } from '@sharedid-edge/data-updates/cloudflare';

it('validates and hashes snapshots inside workerd, with Workers-compatible storage bindings', async () => {
  // These assignments check the published structural API against the actual generated Workers runtime types.
  const r2: (binding: R2Bucket) => SnapshotStore = r2Store;
  const kv: (binding: KVNamespace) => SnapshotStore = kvStore;
  const values = new Map<string, string>();
  const store = kvStore({
    get: key => Promise.resolve(values.get(key) ?? null),
    put: (key, value) => { values.set(key, value); return Promise.resolve(); },
    delete: key => { values.delete(key); return Promise.resolve(); }
  });
  expect(r2).toBe(r2Store);
  expect(kv).toBe(kvStore);
  const source: UpdateSource<string> = {
    name: 'list', download: () => Promise.resolve({ bytes: new TextEncoder().encode('fixture') }),
    decode: bytes => new TextDecoder().decode(bytes),
    validate: value => {
      if (typeof value !== 'string') throw new TypeError('Invalid fixture');
      return value;
    }
  };
  expect(await refreshData(source, { store })).toEqual({ name: 'list', status: 'updated' });
  const cache = new SnapshotCache(store, 'list', source.validate);
  expect(await cache.reload()).toBe(true);
  expect(cache.current?.data).toBe('fixture');
});

function r2Bucket(value: unknown): R2Bucket {
  if (typeof value !== 'object' || value === null || !('put' in value) || !('get' in value) || !('delete' in value)) {
    throw new TypeError('Missing SID_TEST_DATA bucket');
  }
  return value as R2Bucket; // The test bucket binding from vitest.config.ts, whose methods were checked above.
}

it('publishes R2 manifests only over the version read, against the Workers runtime\'s R2', async () => {
  const store = r2Store(r2Bucket(Reflect.get(env, 'SID_TEST_DATA')));
  const key = 'list/current.json';
  expect(await store.getVersioned?.(key)).toBeUndefined();
  expect(await store.putIfVersion?.(key, 'first', undefined)).toBe(true);
  expect(await store.putIfVersion?.(key, 'again', undefined)).toBe(false);
  const read = await store.getVersioned?.(key);
  expect(read?.value).toBe('first');
  expect(await store.putIfVersion?.(key, 'second', read?.version)).toBe(true);
  // A write that was sent with the version read before 'second' is refused.
  expect(await store.putIfVersion?.(key, 'stale', read?.version)).toBe(false);
  expect(await store.get(key)).toBe('second');
  await store.delete(key);
  expect(await store.get(key)).toBeUndefined();
});
