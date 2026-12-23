import { interfaceCopy } from '../interfaceCopy';
import { apiQuery } from './client';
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
