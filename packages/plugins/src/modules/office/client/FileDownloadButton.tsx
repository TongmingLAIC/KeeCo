import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Download, Share2 } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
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

async function exportAttachment(entry: FileEntry, signal?: AbortSignal, requestKey?: string) {
  signal?.throwIfAborted();
  if (entry.kind === 'folder') throw new Error(interfaceCopy('请选择文件'));
  if (entry.kind !== 'document') return entry.id;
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

export async function downloadFileEntry(
  entry: FileEntry,
  signal?: AbortSignal,
  requestKey?: string
) {
  if (entry.kind === 'attachment' && entry.localFile)
    return downloadCatalogAttachment(entry, signal);
  const attachmentId = await exportAttachment(entry, signal, requestKey);
  if (hostCapability('deviceActions'))
    await performMobileDeviceAction('file.export', { attachmentId }, signal);
  else await downloadAgentAttachment(attachmentId, entry.name, signal);
}

export function FileDownloadButton({
  entry,
  download,
  share = false
}: {
  entry: FileEntry;
  download?: (signal?: AbortSignal) => Promise<void>;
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
    if (share && !download && hostCapability('deviceActions')) {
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
  }, [entry.id, entry.kind, entry.mediaType, entry.version, download, share]);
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
          : downloadFileEntry(entry, controller.signal, exportKey.current));
      } else {
        const attachmentId = await exportAttachment(entry, controller.signal, exportKey.current);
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
          entry.kind === 'attachment' ? interfaceCopy('下载附件') : interfaceCopy('下载文件')
        }
        title={interfaceCopy('下载文件')}
        disabled={busy}
        onClick={() => run('download')}
      >
        <Download size={16} />
      </Button>
      {share && actions.includes('file.share') ? (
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
