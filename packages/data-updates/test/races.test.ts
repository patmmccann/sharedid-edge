import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSnapshot, refreshData, sha256, SnapshotCache, type UpdateSource } from '../src/index.js';
import { gate, listSource, MemoryStore, numbers, VersionedMemoryStore } from './helpers.js';

// A timed-out storage request isn't cancelled. These hold one request open, time its run out while it's in flight
// (fake timers: the update's timeout fires exactly then), let a later run work, then complete the request, and check
// what readers see afterwards.

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

/** Fires the timeout of the run that is waiting for the held request. */
const timeOut = (): void => { vi.advanceTimersByTime(30_000); };

const MANIFEST = 'list/current.json';
const bodies = (store: MemoryStore): string[] => [...store.values.keys()].filter(key => key !== MANIFEST);
const changing = (values: readonly number[]): UpdateSource<readonly number[]> => ({
  ...listSource(), download: () => Promise.resolve({ bytes: new TextEncoder().encode(JSON.stringify(values)) })
});

async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try { return await work(); } finally { log.mockRestore(); }
}

describe('a manifest write that completes after its run timed out', () => {
  it('cannot replace a newer manifest on a store with conditional writes', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const putIfVersion = store.putIfVersion.getMockImplementation();
    if (putIfVersion === undefined) throw new Error('Missing test store');
    const late = gate();
    let landed: Promise<boolean> | undefined;
    store.putIfVersion.mockImplementationOnce((key, value, version) => {
      landed = late.promise.then(() => putIfVersion(key, value, version));
      timeOut();
      return landed;
    });
    expect(await refreshData(changing([2]), { store, now: () => 2000 })).toMatchObject({ status: 'failed' });
    expect(landed).toBeDefined();
    expect(await refreshData(changing([3]), { store, now: () => 3000 })).toMatchObject({ status: 'updated' });
    const newer = store.values.get(MANIFEST);
    late.open();
    expect(await landed).toBe(false);
    expect(store.values.get(MANIFEST)).toBe(newer);
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [3], checkedAt: 3000 });
  });

  it('loses to a run that published while it was in flight, and that run\'s manifest stands', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const putIfVersion = store.putIfVersion.getMockImplementation();
    if (putIfVersion === undefined) throw new Error('Missing test store');
    // The second run reads the manifest, then the first run's late write lands before the second publishes.
    const late = gate();
    let landed: Promise<boolean> | undefined;
    store.putIfVersion.mockImplementationOnce((key, value, version) => {
      landed = late.promise.then(() => putIfVersion(key, value, version));
      timeOut();
      return landed;
    });
    expect(await refreshData(changing([2]), { store, now: () => 2000 })).toMatchObject({ status: 'failed' });
    const second = refreshData({ ...changing([3]), download: async () => {
      late.open();
      expect(await landed).toBe(true);
      return { bytes: new TextEncoder().encode('[3]') };
    } }, { store, now: () => 3000 });
    expect(await quietly(() => second)).toMatchObject({ status: 'failed' });
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [2], checkedAt: 2000 });
    expect(await refreshData(changing([3]), { store, now: () => 4000 })).toMatchObject({ status: 'updated' });
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [3], checkedAt: 4000 });
  });

  it('can land on a store without conditional writes, pointing at its own body, while warm readers keep newer data', async () => {
    const store = new MemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const put = store.put.getMockImplementation();
    if (put === undefined) throw new Error('Missing test store');
    const late = gate();
    let landed: Promise<void> | undefined;
    store.put.mockImplementation((key, value) => {
      if (key !== MANIFEST || landed !== undefined) return put(key, value);
      landed = late.promise.then(() => put(key, value));
      timeOut();
      return landed;
    });
    expect(await refreshData(changing([2]), { store, now: () => 2000 })).toMatchObject({ status: 'failed' });
    expect(await refreshData(changing([3]), { store, now: () => 3000 })).toMatchObject({ status: 'updated' });
    const cache = new SnapshotCache(store, 'list', numbers, 0, () => 3000);
    expect(await cache.reload()).toBe(true);
    late.open();
    await landed;
    // The stale manifest is published, but it references a body that exists; a warm reader rejects its older date.
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [2], checkedAt: 2000 });
    expect(await cache.reload()).toBe(false);
    expect(cache.current).toMatchObject({ data: [3], checkedAt: 3000 });
    expect(await refreshData(changing([3]), { store, now: () => 4000 })).toMatchObject({ status: 'updated' });
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [3], checkedAt: 4000 });
  });
});

describe('a delete that completes after its run timed out', () => {
  it.each([
    ['conditional', () => new VersionedMemoryStore()],
    ['unconditional', () => new MemoryStore()]
  ])('never removes a body a later manifest references, even for data seen before (%s store)', async (_kind, create) => {
    const store = create();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const [first] = bodies(store);
    const remove = store.delete.getMockImplementation();
    if (first === undefined || remove === undefined) throw new Error('Missing test store');
    const late = gate();
    let deleted: Promise<void> | undefined;
    store.delete.mockImplementationOnce(key => {
      deleted = late.promise.then(() => remove(key));
      timeOut();
      return deleted;
    });
    // The run publishes [2], then gives up on deleting the body of [1].
    expect(await quietly(() => refreshData(changing([2]), { store, now: () => 2000 }))).toMatchObject({ status: 'updated' });
    expect(deleted).toBeDefined();
    // A later run publishes [1] again while that deletion is still outstanding.
    expect(await refreshData(changing([1]), { store, now: () => 3000 })).toMatchObject({ status: 'updated' });
    late.open();
    await deleted;
    expect(store.values.has(first)).toBe(false);
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [1], checkedAt: 3000 });
  });

  it('never lets a retried deletion from a failed run remove a later run\'s body', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const [first] = bodies(store);
    if (first === undefined) throw new Error('Missing test body');
    store.delete.mockRejectedValueOnce(new Error('denied'));
    await quietly(() => refreshData(changing([2]), { store, now: () => 2000 })); // [1]'s body stays pending.
    const remove = store.delete.getMockImplementation();
    if (remove === undefined) throw new Error('Missing test store');
    const late = gate();
    let deleted: Promise<void> | undefined;
    store.delete.mockImplementationOnce(key => {
      deleted = late.promise.then(() => remove(key));
      timeOut();
      return deleted;
    });
    // This run retries that deletion before publishing and times out waiting for it, so it fails.
    expect(await quietly(() => refreshData(changing([1]), { store, now: () => 3000 }))).toMatchObject({ status: 'failed' });
    expect(deleted).toBeDefined();
    // A later run publishes [1] again while that deletion is still outstanding.
    expect(await refreshData(changing([1]), { store, now: () => 4000 })).toMatchObject({ status: 'updated' });
    late.open();
    await deleted;
    expect(store.values.has(first)).toBe(false);
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [1], checkedAt: 4000 });
  });
});

describe('a body write that completes after its run timed out', () => {
  it('leaves the published snapshot readable', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const put = store.put.getMockImplementation();
    if (put === undefined) throw new Error('Missing test store');
    const late = gate();
    let landed: Promise<void> | undefined;
    store.put.mockImplementationOnce((key, value) => {
      landed = late.promise.then(() => put(key, value));
      timeOut();
      return landed;
    });
    expect(await refreshData(changing([2]), { store, now: () => 2000 })).toMatchObject({ status: 'failed' });
    expect(await refreshData(changing([2]), { store, now: () => 3000 })).toMatchObject({ status: 'updated' });
    late.open();
    await landed;
    expect(await readSnapshot(store, 'list', numbers)).toMatchObject({ data: [2], checkedAt: 3000 });
  });
});

describe('generations', () => {
  it('numbers publications, skips unchanged data across generations and upgrades a manifest without one', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const first = JSON.parse(store.values.get(MANIFEST) ?? '{}') as unknown;
    expect(first).toMatchObject({ generation: 1 });
    expect(first).toHaveProperty('content', await sha256('[1]'));
    expect(await refreshData(changing([1]), { store, now: () => 2000 })).toMatchObject({ status: 'unchanged' });
    expect(JSON.parse(store.values.get(MANIFEST) ?? '{}')).toMatchObject({ generation: 2 });
    expect(bodies(store)).toHaveLength(1);
    // A manifest written without generation or content: the data is rewritten once, under a new key.
    const legacy = new VersionedMemoryStore();
    const body = JSON.stringify({ version: 1, data: [1] });
    const hash = await sha256(body);
    legacy.values.set(`list/${hash}.json`, body);
    legacy.values.set(MANIFEST, JSON.stringify({ version: 1, source: 'list', hash, checkedAt: 1000, variant: '1' }));
    expect(await readSnapshot(legacy, 'list', numbers)).toMatchObject({ data: [1] });
    expect(await refreshData(changing([1]), { store: legacy, now: () => 2000 })).toMatchObject({ status: 'updated' });
    expect(legacy.values.has(`list/${hash}.json`)).toBe(false);
    expect(await refreshData(changing([1]), { store: legacy, now: () => 3000 })).toMatchObject({ status: 'unchanged' });
    expect(await readSnapshot(legacy, 'list', numbers)).toMatchObject({ data: [1], checkedAt: 3000 });
  });

  it('fails a download whose data serializes to nothing, keeping the manifest as it was', async () => {
    const store = new VersionedMemoryStore();
    await refreshData(changing([1]), { store, now: () => 1000 });
    const previous = store.values.get(MANIFEST);
    const source: UpdateSource = { ...changing([1]), decode: () => ({ toJSON: () => undefined }), validate: value => value };
    expect(await refreshData(source, { store, now: () => 2000 })).toMatchObject({ status: 'failed' });
    expect(store.values.get(MANIFEST)).toBe(previous);
  });

  it('rejects malformed generations and content hashes', async () => {
    const store = new MemoryStore();
    const base = { version: 1, source: 'list', hash: 'a'.repeat(64), checkedAt: 1 };
    for (const extra of [{ generation: 0 }, { generation: 1.5 }, { generation: '2' }, { content: 'xyz' }]) {
      store.values.set(MANIFEST, JSON.stringify({ ...base, ...extra }));
      await expect(readSnapshot(store, 'list', numbers)).rejects.toThrow('Invalid snapshot manifest');
    }
  });
});
