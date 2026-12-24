import { interfaceCopy } from '../interfaceCopy';
import { apiQuery, apiRequest } from './client';
import type { FileEntry } from './types/files';

export async function readLocalFileEntry(id: string, signal: AbortSignal) {
  const entry = await apiQuery<FileEntry>('/api/v1/files/entry', {
    query: { kind: 'attachment', id },
    signal
  });
  if (entry.kind !== 'attachment' || entry.id !== id || entry.localFile !== true)
    throw new Error(interfaceCopy('来源返回的文件不匹配'));
  return entry;
}

export async function saveLocalFileText(
  id: string,
  expectedDigest: string,
  text: string,
  signal: AbortSignal
) {
  const result = await apiRequest<{ id: string; localDigest: string; sizeBytes: number }>(
    '/api/v1/files/local-content',
    { method: 'POST', body: { id, expectedDigest, text }, signal }
  );
  if (
    result.id !== id ||
    !/^[a-f0-9]{64}$/.test(result.localDigest) ||
    !Number.isSafeInteger(result.sizeBytes) ||
    result.sizeBytes < 0
  )
    throw new Error(interfaceCopy('来源返回的文件不匹配'));
  return result;
}
