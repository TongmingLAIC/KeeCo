import type { ComponentProps } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import type { FileEntry } from '@keeco/shared/api/types/files';
import {
  FileDownloadButton as DownloadButton,
  downloadFileEntry as download
} from '@keeco/components/advanced/FileDownloadButton';
import { invokeOffice } from './api/office';

async function exportDocument(entry: FileEntry, signal?: AbortSignal, requestKey?: string) {
  const result = await invokeOffice(
    'export',
    {
      documentId: entry.id,
      ...(entry.version !== null ? { targetVersion: entry.version } : {})
    },
    requestKey ?? createClientCorrelationToken(),
    signal
  );
  if (!result.attachmentId) throw new Error(interfaceCopy('文件导出失败'));
  return result.attachmentId;
}

export function downloadFileEntry(entry: FileEntry, signal?: AbortSignal, requestKey?: string) {
  return download(entry, signal, requestKey, exportDocument);
}

export function FileDownloadButton(
  props: Omit<ComponentProps<typeof DownloadButton>, 'exportDocument'>
) {
  return <DownloadButton {...props} exportDocument={exportDocument} />;
}
