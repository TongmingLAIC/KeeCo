import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useState } from 'react';
import { Button as TextButton } from '@keeco/components/basic';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { loadOfficeRenderPreview } from './api/office';
import { useOfficePreview } from './OfficePreview';
import { useSlotSignal, type ResourceViewerOwner } from '@keeco/client-ui';
import type { ReadOfficeSnapshot } from '@keeco/client-ui/office';
import { OfficeSnapshotContent } from './OfficeSnapshotContent';
export { OfficeSnapshotContent } from './OfficeSnapshotContent';
export type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';
import './OfficeSnapshotPreview.css';

/** A pinned read model; no editable session, import, save, or mutation callback. */
export function OfficeSnapshotPreview({
  sessionId,
  resourceId,
  versionRef,
  description,
  readSnapshot,
  fallback
}: ResourceViewerOwner) {
  const lifetime = useSlotSignal();
  const read = useCallback<ReadOfficeSnapshot>(
    async (operation, target, signal) => {
      const combined =
        lifetime && signal ? AbortSignal.any([lifetime, signal]) : (lifetime ?? signal);
      combined?.throwIfAborted();
      const view = (await readSnapshot(operation, target, combined)) as OfficeDocument;
      if (
        view.documentId !== description.documentId ||
        view.version !== description.documentVersion ||
        `sha256:${view.digest}` !== description.digest
      )
        throw new Error('snapshot_revision_mismatch');
      return operation === 'render' ? loadOfficeRenderPreview(view, combined) : view;
    },
    [
      readSnapshot,
      lifetime,
      description.documentId,
      description.documentVersion,
      description.digest
    ]
  );
  const pdf =
    description.mediaType === 'application/pdf' || /\.pdf$/i.test(description.name ?? '')
      ? fallback
      : undefined;
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { openOfficePreview, officeWorkspaceAvailable } = useOfficePreview();
  const [state, setState] = useState<{ key: string; view?: OfficeDocument; error?: string }>();
  const [openError, setOpenError] = useState('');
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([
    sessionId,
    resourceId,
    versionRef,
    description.documentVersion,
    description.digest,
    retry
  ]);
  useEffect(() => {
    if (pdf) return;
    const controller = new AbortController();
    void read(
      'inspect',
      undefined,
      lifetime ? AbortSignal.any([controller.signal, lifetime]) : controller.signal
    )
      .then((view) => {
        if (!controller.signal.aborted) setState({ key, view });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setState({ key, error: '暂时无法读取这份快照，请重试或下载原件。' });
      });
    return () => controller.abort();
  }, [key, read, Boolean(pdf), lifetime]);
  const current = state?.key === key ? state : undefined;
  const view = current?.view;
  return (
    <section
      className="office-snapshot"
      aria-label={interfaceCopy('文档快照 {{v0}}', { v0: versionRef })}
    >
      <header>
        <span>
          {interfaceCopy('文档快照 · v')}
          {description.documentVersion}
          {interfaceCopy(' · 只读')}
        </span>
        {officeWorkspaceAvailable && description.documentId ? (
          <TextButton
            type="text"
            onClick={async () => {
              setOpenError('');
              if (
                (await openOfficePreview({
                  documentId: description.documentId!,
                  name: description.name || '文档'
                })) === false
              )
                setOpenError('当前文档暂时无法打开。');
            }}
          >
            {interfaceCopy('打开当前文档')}
          </TextButton>
        ) : null}
      </header>
      {openError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {openError}
        </StatusNotice>
      ) : null}
      {pdf ??
        (current?.error ? (
          <StatusNotice as="div" tone="error" role="alert">
            <p>{current.error}</p>
            <TextButton type="text" onClick={() => setRetry((value) => value + 1)}>
              {interfaceCopy('重试读取快照')}
            </TextButton>
          </StatusNotice>
        ) : !view ? (
          <ContentState busy title={interfaceCopy('正在读取这份快照…')} />
        ) : (
          <OfficeSnapshotContent view={view} read={read} />
        ))}
    </section>
  );
}
