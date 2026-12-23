import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Download, Share2 } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import {
  downloadAgentAttachment,
  downloadCatalogAttachment
} from '@keeco/shared/api/agentAttachments';
import type { FileEntry } from '@keeco/shared/api/types/files';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import type { MobileDeviceAction } from '@keeco/contracts/mobile-device';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

type ExportDocument = (
  entry: FileEntry,
  signal?: AbortSignal,
  requestKey?: string
) => Promise<string>;

async function exportAttachment(
  entry: FileEntry,
  signal?: AbortSignal,
  requestKey?: string,
  exportDocument?: ExportDocument
) {
  signal?.throwIfAborted();
  if (entry.kind === 'folder') throw new Error(interfaceCopy('请选择文件'));
  if (entry.kind !== 'document') return entry.id;
  if (!exportDocument) throw new Error(interfaceCopy('文件导出失败'));
  return exportDocument(entry, signal, requestKey);
}

export async function downloadFileEntry(
  entry: FileEntry,
  signal?: AbortSignal,
  requestKey?: string,
  exportDocument?: ExportDocument
) {
  if (entry.kind === 'attachment' && entry.localFile)
    return downloadCatalogAttachment(entry, signal);
  const attachmentId = await exportAttachment(entry, signal, requestKey, exportDocument);
  if (hostCapability('deviceActions'))
    await performMobileDeviceAction('file.export', { attachmentId }, signal);
  else await downloadAgentAttachment(attachmentId, entry.name, signal);
}

export function FileDownloadButton({
  entry,
  download,
  exportDocument,
  share = false
}: {
  entry: FileEntry;
  download?: (signal?: AbortSignal) => Promise<void>;
  exportDocument?: ExportDocument;
  /** The caller's delivery flow requests sharing; device support alone does not. */
  share?: boolean;
}) {
  useInterfaceLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [actions, setActions] = useState<MobileDeviceAction[]>([]);
  const operation = useRef<AbortController | null>(null);
  // Retry the same export for this version without publishing another attachment.
  const exportKey = useRef('');
  useEffect(() => {
    const controller = new AbortController();
    exportKey.current = createClientCorrelationToken();
    setActions([]);
    setBusy(false);
    setError('');
    if (share && !download && !entry.localFile && hostCapability('deviceActions')) {
      void mobileDeviceCapabilities(controller.signal)
        .then((available) => {
          if (!controller.signal.aborted) setActions(available);
        })
        .catch(() => undefined);
    }
    return () => {
      controller.abort();
      operation.current?.abort();
      operation.current = null;
    };
  }, [
    entry.id,
    entry.kind,
    entry.mediaType,
    entry.version,
    entry.localFile,
    download,
    exportDocument,
    share
  ]);
  const run = (action: 'download' | 'file.share') => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    void (async () => {
      if (action === 'download') {
        await (download
          ? download(controller.signal)
          : downloadFileEntry(entry, controller.signal, exportKey.current, exportDocument));
      } else {
        const attachmentId = await exportAttachment(
          entry,
          controller.signal,
          exportKey.current,
          exportDocument
        );
        await performMobileDeviceAction(action, { attachmentId }, controller.signal);
      }
    })()
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : interfaceCopy('操作失败，请重试。')
          );
      })
      .finally(() => {
        if (operation.current === controller) operation.current = null;
        if (!controller.signal.aborted) setBusy(false);
      });
  };
  return (
    <>
      <Button
        type="text"
        aria-label={
          entry.kind === 'attachment' && !entry.localFile
            ? interfaceCopy('下载附件')
            : interfaceCopy('下载文件')
        }
        title={interfaceCopy('下载文件')}
        disabled={busy}
        onClick={() => run('download')}
      >
        <Download size={16} />
      </Button>
      {share && !entry.localFile && actions.includes('file.share') ? (
        <Button
          type="text"
          disabled={busy}
          aria-label={interfaceCopy('转发文件')}
          onClick={() => run('file.share')}
        >
          <Share2 size={16} />
          {interfaceCopy('转发')}
        </Button>
      ) : null}
      {busy ? (
        <StatusNotice as="span" tone="info" role="status">
          {interfaceCopy('处理中…')}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </>
  );
}
