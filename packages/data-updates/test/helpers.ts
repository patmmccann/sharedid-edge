import { vi } from 'vitest';
import type { SnapshotStore, UpdateSource, VersionedValue } from '../src/index.js';

export class MemoryStore implements SnapshotStore {
  readonly values = new Map<string, string>();
  readonly get = vi.fn((key: string): Promise<string | undefined> => Promise.resolve(this.values.get(key)));
  readonly put = vi.fn((key: string, value: string): Promise<void> => { this.values.set(key, value); return Promise.resolve(); });
  readonly delete = vi.fn((key: string): Promise<void> => { this.values.delete(key); return Promise.resolve(); });
}

export function numbers(value: unknown): readonly number[] {
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === 'number' && Number.isFinite(item))) throw new TypeError('Invalid list');
  return value as number[]; // Every element was checked above.
}

export function listSource(): UpdateSource<readonly number[]> {
  return {
    name: 'list', validate: numbers,
    download: vi.fn(() => Promise.resolve({ bytes: new TextEncoder().encode('[1,2]'), etag: 'first', url: 'https://data.example/list' })),
    decode: bytes => numbers(JSON.parse(new TextDecoder().decode(bytes)))
  };
}

/** A store with compare-and-swap whose version is the stored text, as S3's ETag is a digest of the object. */
export class VersionedMemoryStore extends MemoryStore {
  readonly getVersioned = vi.fn((key: string): Promise<VersionedValue | undefined> => {
    const value = this.values.get(key);
    return Promise.resolve(value === undefined ? undefined : { value, version: value });
  });
  readonly putIfVersion = vi.fn((key: string, value: string, version: string | undefined): Promise<boolean> => {
    if (this.values.get(key) !== version) return Promise.resolve(false);
    this.values.set(key, value);
    return Promise.resolve(true);
  });
}

/** A promise the test settles when it chooses: a storage request that the store completes late. */
export function gate(): { readonly promise: Promise<void>; open(): void } {
  let open = (): void => undefined;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}
