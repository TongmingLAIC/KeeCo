import { createHash } from 'node:crypto';
import type { ObjectStore } from '@keeco/storage';

export async function readVerifiedTraceArchive(
  store: ObjectStore,
  key: string,
  expected: { bytes: number; sha256: string }
): Promise<Buffer> {
  const body = await store.get(key);
  if (!body) throw new Error(`trace_archive_missing: ${key}`);
  if (
    body.length !== expected.bytes ||
    createHash('sha256').update(body).digest('hex') !== expected.sha256
  )
    throw new Error(`trace_archive_corrupt: ${key}`);
  return body;
}
