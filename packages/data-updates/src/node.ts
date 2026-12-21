import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isSnapshotKey, sha256, type SnapshotStore } from './snapshot.js';

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// Replacements of one file in this process run one at a time, so a conditional write's check and rename can't
// interleave with another write. Separate processes are kept apart by the command's update lock.
const queues = new Map<string, Promise<unknown>>();

async function exclusive<R>(target: string, work: () => Promise<R>): Promise<R> {
  const result = (queues.get(target) ?? Promise.resolve()).then(work, work);
  const tail = result.catch(() => undefined);
  queues.set(target, tail);
  try { return await result; } finally { if (queues.get(target) === tail) queues.delete(target); }
}

async function readText(target: string): Promise<string | undefined> {
  try { return await readFile(target, 'utf8'); } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/**
 * Private files with atomic replacement. A crash before rename leaves the published snapshot unchanged. A file's
 * version is the SHA-256 of its contents; a conditional write checks it and renames while no other write to that
 * file in this process can run.
 */
export function fileStore(directory: string): SnapshotStore {
  function path(key: string): string {
    if (!isSnapshotKey(key)) throw new TypeError('Invalid snapshot key');
    return resolve(join(directory, key));
  }
  /** Writes a private temporary file, then renames it over the target when `replace` (run exclusively) allows. */
  async function write(key: string, value: string, replace: (target: string) => Promise<boolean>): Promise<boolean> {
    const target = path(key);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(value, 'utf8'); await file.sync(); } finally { await file.close(); }
      return await exclusive(target, async () => {
        if (!await replace(target)) return false;
        await rename(temporary, target);
        return true;
      });
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
  return {
    async get(key) { return readText(path(key)); },
    async put(key, value) { await write(key, value, () => Promise.resolve(true)); },
    async delete(key) {
      try { await unlink(path(key)); } catch (error) {
        if (!missing(error)) throw error;
      }
    },
    async getVersioned(key) {
      const value = await readText(path(key));
      return value === undefined ? undefined : { value, version: await sha256(value) };
    },
    async putIfVersion(key, value, version) {
      return write(key, value, async target => {
        const stored = await readText(target);
        return stored === undefined ? version === undefined : version === await sha256(stored);
      });
    }
  };
}
