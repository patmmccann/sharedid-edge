import { runUpdates, type UpdateOptions, type UpdateSource } from './update.js';
import type { SnapshotStore } from './snapshot.js';

/** Structural types keep Workers runtime declarations out of the platform-neutral API. */
export interface KVBinding {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface R2Binding {
  get(key: string): Promise<{ readonly httpEtag: string; text(): Promise<string> } | null>;
  /** Resolves null, storing nothing, when an `onlyIf` precondition fails. */
  put(key: string, value: string, options?: { onlyIf: Headers }): Promise<unknown>;
  delete(key: string): Promise<void>;
}

/** KV has no conditional writes: publication is an unconditional put (see the package README's storage contract). */
export function kvStore(binding: KVBinding): SnapshotStore {
  return { async get(key) { return await binding.get(key) ?? undefined; }, async put(key, value) { await binding.put(key, value); }, async delete(key) { await binding.delete(key); } };
}

/** R2 publishes `current.json` with `If-Match` on the ETag the run read, or `If-None-Match: *` when there was none. */
export function r2Store(binding: R2Binding): SnapshotStore {
  return {
    async get(key) { return (await binding.get(key))?.text(); },
    async put(key, value) { await binding.put(key, value); },
    async delete(key) { await binding.delete(key); },
    async getVersioned(key) {
      const object = await binding.get(key);
      return object === null ? undefined : { value: await object.text(), version: object.httpEtag };
    },
    async putIfVersion(key, value, version) {
      const onlyIf = new Headers(version === undefined ? { 'If-None-Match': '*' } : { 'If-Match': version });
      return await binding.put(key, value, { onlyIf }) !== null;
    }
  };
}

/** Return this promise from scheduled, or pass it to ctx.waitUntil: failures must reach the platform's job monitor. */
export async function scheduledUpdate(sources: readonly UpdateSource[], options: UpdateOptions): Promise<void> {
  const reports = await runUpdates(sources, options);
  if (reports.some(report => report.status === 'failed')) throw new Error('Scheduled reference-data update failed');
}
