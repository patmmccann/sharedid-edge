import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { SnapshotStore } from './snapshot.js';

function missing(error: unknown): boolean {
  return error instanceof Error && error.name === 'NoSuchKey';
}

/** 412: the object changed or (for If-None-Match) exists. 409: a conflicting write to it is in progress. */
function preconditionFailed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'PreconditionFailed' || error.name === 'ConditionalRequestConflict') return true;
  const metadata: unknown = '$metadata' in error ? error.$metadata : undefined;
  const status: unknown = typeof metadata === 'object' && metadata !== null && 'httpStatusCode' in metadata ? metadata.httpStatusCode : undefined;
  return status === 412 || status === 409;
}

/**
 * Use a private bucket with Get/Put/DeleteObject scoped to its snapshot prefix. The updater also needs ListBucket on the
 * bucket ARN so missing objects return NoSuchKey rather than AccessDenied. No static AWS credentials are required.
 * `current.json` is published with S3 conditional writes (`If-Match`, or `If-None-Match: *` for the first one).
 */
export function s3Store(bucket: string, prefix = 'sharedid-data/', client: S3Client = new S3Client({})): SnapshotStore {
  if (bucket === '' || !prefix.endsWith('/')) throw new TypeError('Invalid snapshot bucket or prefix');
  async function read(key: string): Promise<{ value: string; version: string | undefined } | undefined> {
    try {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: prefix + key }));
      const value = await result.Body?.transformToString();
      return value === undefined ? undefined : { value, version: result.ETag };
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }
  return {
    async get(key) { return (await read(key))?.value; },
    async put(key, value) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: prefix + key, Body: value, ContentType: 'application/json', CacheControl: 'no-store' }));
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: prefix + key }));
    },
    async getVersioned(key) {
      const result = await read(key);
      if (result === undefined) return undefined;
      if (result.version === undefined) throw new TypeError('S3 returned no ETag');
      return { value: result.value, version: result.version };
    },
    async putIfVersion(key, value, version) {
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket, Key: prefix + key, Body: value, ContentType: 'application/json', CacheControl: 'no-store',
          ...(version === undefined ? { IfNoneMatch: '*' } : { IfMatch: version })
        }));
        return true;
      } catch (error) {
        if (preconditionFailed(error)) return false;
        throw error;
      }
    }
  };
}
