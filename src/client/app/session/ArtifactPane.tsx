import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRemoteSession, useSessionApi } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton, CloseButton } from '@keeco/components/basic/Controls';
/**
 * 统一 Session — ArtifactPane: the session's files, preview first (US10;
 * UX §6.3). Within one conversation a file is shown as its latest result
 * only; an explicit version action opens the revision delivered in its turn.
 * Downloads go through the delivery-manifest content route — real bytes with
 * the pinned digest.
 */

import type { JSX } from 'react';

import { useEffect, useMemo, useState } from 'react';
import { Code2, Download, Eye, MessageSquarePlus, PanelLeftOpen } from 'lucide-react';
import { useOfficePreview } from '@keeco/plugins/documents/client/OfficePreview';
import {
  artifactKind,
  artifactTypeLabel,
  formatByteSize,
  isOlderArtifactVersion
} from '../../shared/domain/artifactPayload';
import { ArtifactPreview, artifactHasSource, useResourceDescription } from './ArtifactPreview';
import type { SessionItemView } from './types';
import type { SessionResourceDescription } from './sessionApi';
import { FileTabActions } from '@keeco/plugins/documents/client/FileTabActions';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';

export interface ArtifactReference {
  resourceId: string;
  versionRef: string;
}

interface ArtifactPaneProps {
  /** Allows restored pinned tabs to read before their timeline page is loaded. */
  sessionId?: string;
  artifacts: SessionItemView[];
  actionsContainer?: HTMLElement | null;
  browseOnly?: boolean;
  listLabel?: string;
  onOpen?: (resourceId: string, versionRef: string) => void;
  onTitle?: (title: string) => void;
  onBrowse?: () => void;
  /** Opens one file, e.g. from a file card in the timeline. */
  focus?: { resourceId: string; versionRef?: string; key: number };
  onReference?: (reference: ArtifactReference) => void;
  onClose?: () => void;
}

/** These open in the document workspace from the preview itself. */

interface ArtifactRow {
  item: SessionItemView;
  payload: { resourceId?: string; versionRef?: string; digest?: string; state?: string };
}

function ArtifactDetail({
  address,
  historical = false,
  actionsContainer,
  onBack,
  onTitle,
  onReference,
  onClose
}: {
  address: { sessionId: string; resourceId?: string; versionRef?: string; state?: string };
  historical?: boolean;
  actionsContainer?: HTMLElement | null;
  onBack?: () => void;
  onTitle?: (title: string) => void;
  onReference?: ArtifactPaneProps['onReference'];
  onClose?: () => void;
}) {
  const { downloadSessionResource } = useSessionApi();
  const remote = useRemoteSession();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { resourceId, versionRef, sessionId } = address;
  const { description, failed, retry } = useResourceDescription(sessionId, resourceId, versionRef);
  const { openOfficePreview, officeWorkspaceAvailable } = useOfficePreview();
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  // The header keeps the last known name while a newer result loads.
  const [known, setKnown] = useState(description);
  if (description && description !== known) setKnown(description);
  const heading = description ?? (failed ? undefined : known);
  const kind = artifactKind(heading?.name, heading?.mediaType);
  const name = heading?.name || '文件';
  const pinnedOffice = Boolean(description?.documentId && description.documentVersion);
  useEffect(() => {
    if (heading?.name)
      onTitle?.(
        pinnedOffice ? `${heading.name} · 快照 v${description?.documentVersion}` : heading.name
      );
  }, [heading?.name, onTitle, pinnedOffice, description?.documentVersion]);
  const meta = [
    heading ? artifactTypeLabel(kind) : undefined,
    heading ? formatByteSize(heading.contentLength) : undefined,
    address.state === 'stale' ? '待复核' : undefined
  ].filter(Boolean);
  const actions = (
    <>
      {description && artifactHasSource(kind) ? (
        <>
          <ControlButton
            htmlType="button"
            className="sess-icon-button"
            aria-label={interfaceCopy('预览')}
            title={interfaceCopy('预览')}
            aria-pressed={mode === 'preview'}
            onClick={() => setMode('preview')}
          >
            <Eye size={16} />
          </ControlButton>
          <ControlButton
            htmlType="button"
            className="sess-icon-button"
            aria-label={interfaceCopy('代码')}
            title={interfaceCopy('代码')}
            aria-pressed={mode === 'source'}
            onClick={() => setMode('source')}
          >
            <Code2 size={16} />
          </ControlButton>
        </>
      ) : null}
      {onReference && resourceId && versionRef ? (
        <ControlButton
          htmlType="button"
          className="sess-icon-button"
          aria-label={pinnedOffice ? interfaceCopy('引用此版本') : interfaceCopy('继续修改')}
          title={
            pinnedOffice ? interfaceCopy('引用这份固定版本') : interfaceCopy('引用这份文件继续修改')
          }
          onClick={() => onReference({ resourceId, versionRef })}
        >
          <MessageSquarePlus size={16} />
        </ControlButton>
      ) : null}
      {!remote &&
      description?.documentId &&
      officeWorkspaceAvailable &&
      !['pdf', 'word', 'sheet', 'slides'].includes(kind) ? (
        <ControlButton
          htmlType="button"
          className="sess-icon-button"
          aria-label={interfaceCopy('在文档区打开')}
          title={interfaceCopy('在文档区打开')}
          onClick={() => openOfficePreview({ documentId: description.documentId!, name })}
        >
          <PanelLeftOpen size={16} />
        </ControlButton>
      ) : null}
      {resourceId && versionRef ? (
        <ControlButton
          htmlType="button"
          className="sess-icon-button"
          aria-label={interfaceCopy('下载')}
          title={interfaceCopy('下载')}
          disabled={downloading}
          onClick={() => {
            setDownloading(true);
            setError('');
            void downloadSessionResource(sessionId, resourceId, versionRef)
              .catch(() => setError('下载失败，请检查资源权限后重试。'))
              .finally(() => setDownloading(false));
          }}
        >
          <Download size={16} />
        </ControlButton>
      ) : null}
      {actionsContainer === undefined && onClose ? <ArtifactCloseButton onClose={onClose} /> : null}
    </>
  );
  return (
    <section className="sess-artifact-detail" aria-label={name}>
      {actionsContainer !== undefined ? (
        <FileTabActions container={actionsContainer} more={actions} />
      ) : (
        <MaterialDetailHeader
          title={name}
          meta={meta.join(' · ')}
          onBack={onBack}
          actions={
            <div
              className="sess-artifact-actions"
              role="group"
              aria-label={interfaceCopy('文件工具栏')}
            >
              {actions}
            </div>
          }
        />
      )}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert" className="sess-artifact-inline-error">
          {error}
        </StatusNotice>
      ) : null}
      <div className="sess-artifact-stage">
        {failed ? (
          <StatusNotice
            as="p"
            tone="warning"
            role="alert"
            className="sess-artifact-placeholder"
            data-tone="error"
            actions={<ControlButton onClick={retry}>{interfaceCopy('重试')}</ControlButton>}
          >
            {interfaceCopy('无法读取这份文件，请检查资源权限后重试。')}
          </StatusNotice>
        ) : !description || !resourceId || !versionRef ? (
          <ContentState
            busy
            title={interfaceCopy('正在读取…')}
            className="sess-artifact-placeholder"
          />
        ) : (
          <ArtifactPreview
            key={`${resourceId}:${versionRef}`}
            sessionId={sessionId}
            resourceId={resourceId}
            versionRef={versionRef}
            description={description}
            historical={historical}
            mode={artifactHasSource(kind) ? mode : 'preview'}
            onClose={onBack ?? (() => undefined)}
            onOfficeOpen={onClose}
          />
        )}
      </div>
    </section>
  );
}

function ArtifactCloseButton({ onClose }: { onClose: () => void }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <CloseButton
      className="sess-icon-button"
      label={interfaceCopy('关闭面板')}
      title={interfaceCopy('关闭面板')}
      iconSize={17}
      onClick={onClose}
    />
  );
}

export default function ArtifactPane({
  sessionId,
  artifacts,
  actionsContainer,
  browseOnly = false,
  listLabel = interfaceCopy('文件'),
  onOpen,
  onTitle,
  onBrowse,
  focus,
  onReference,
  onClose
}: ArtifactPaneProps): JSX.Element | null {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [openResource, setOpenResource] = useState<{
    resourceId: string;
    versionRef?: string;
  } | null>(focus ? { resourceId: focus.resourceId, versionRef: focus.versionRef } : null);
  // One entry per file, holding its latest result.
  const files = useMemo(() => {
    const latest = new Map<string, ArtifactRow>();
    for (const item of artifacts) {
      const payload = (
        item.payload && typeof item.payload === 'object' ? item.payload : {}
      ) as ArtifactRow['payload'];
      const key = payload.resourceId ?? item.itemId;
      if (isOlderArtifactVersion(payload.versionRef, latest.get(key)?.payload.versionRef)) continue;
      latest.delete(key);
      latest.set(key, { item, payload });
    }
    return [...latest.entries()];
  }, [artifacts]);
  useEffect(() => {
    if (focus) setOpenResource({ resourceId: focus.resourceId, versionRef: focus.versionRef });
    // Only an explicit open request changes the open file.
  }, [focus?.key]);
  const active = browseOnly
    ? null
    : (openResource ?? (files.length === 1 ? { resourceId: files[0]![0] } : null));
  const latestRow = active ? files.find(([key]) => key === active.resourceId)?.[1] : undefined;
  const pinned = active?.versionRef
    ? artifacts.find((item) => {
        const payload = item.payload as ArtifactRow['payload'];
        return (
          payload?.resourceId === active.resourceId && payload.versionRef === active.versionRef
        );
      })
    : undefined;
  const activeRow = active?.versionRef
    ? pinned
      ? { item: pinned, payload: pinned.payload as ArtifactRow['payload'] }
      : undefined
    : latestRow;
  const address = activeRow
    ? { sessionId: activeRow.item.sessionId, ...activeRow.payload }
    : active?.versionRef && sessionId
      ? { sessionId, resourceId: active.resourceId, versionRef: active.versionRef }
      : undefined;
  if (active?.versionRef && !address)
    return (
      <section className="sess-artifacts" aria-label={interfaceCopy('文件')}>
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('所选文件当前不可读取，请重新加载会话。')}
        </StatusNotice>
        {onClose ? <ArtifactCloseButton onClose={onClose} /> : null}
      </section>
    );
  if (active && address)
    return (
      <ArtifactDetail
        actionsContainer={actionsContainer}
        onTitle={onTitle}
        key={`${active.resourceId}:${address.versionRef}`}
        address={address}
        historical={!!active.versionRef && active.versionRef !== latestRow?.payload.versionRef}
        onBack={onBrowse ?? (files.length > 1 ? () => setOpenResource(null) : undefined)}
        onReference={onReference}
        onClose={onClose}
      />
    );
  return (
    <ArtifactFileList
      files={files}
      label={listLabel}
      onOpen={(resourceId) => {
        const version = files.find(([id]) => id === resourceId)?.[1].payload.versionRef;
        if (onOpen && version) onOpen(resourceId, version);
        else setOpenResource({ resourceId });
      }}
      onClose={onClose}
    />
  );
}

function ArtifactFileList({
  files,
  label,
  onOpen,
  onClose
}: {
  files: [string, ArtifactRow][];
  label: string;
  onOpen: (resourceId: string) => void;
  onClose?: () => void;
}) {
  const { describeSessionResource, downloadSessionResource } = useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [descriptions, setDescriptions] = useState<
    Record<string, { versionRef: string; description: SessionResourceDescription }>
  >({});
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void Promise.all(
      files.map(async ([id, row]) => {
        const { resourceId, versionRef } = row.payload;
        if (!resourceId || !versionRef) return;
        try {
          const description = await describeSessionResource(
            row.item.sessionId,
            resourceId,
            versionRef
          );
          if (active)
            setDescriptions((current) => ({ ...current, [id]: { versionRef, description } }));
        } catch {
          if (active) {
            setFailed(true);
            setDescriptions(({ [id]: _, ...current }) => current);
          }
        }
      })
    );
    return () => {
      active = false;
    };
  }, [files, revision]);
  return (
    <section className="sess-artifacts" aria-label={interfaceCopy('文件列表')}>
      <DocumentBrowser
        compact
        browse
        showItemCount={false}
        label={label}
        columns={['size']}
        items={files.map(([id, row]) => {
          const cached = descriptions[id];
          const description =
            cached?.versionRef === row.payload.versionRef ? cached?.description : undefined;
          const kind = artifactKind(description?.name, description?.mediaType);
          return {
            id,
            name: description?.name || '文件',
            row,
            mediaType: description?.mediaType,
            type: [
              artifactTypeLabel(kind),
              row.payload.state === 'stale' && interfaceCopy('待复核')
            ]
              .filter(Boolean)
              .join(' · '),
            canPreview: Boolean(description),
            size: description ? formatByteSize(description.contentLength) : undefined
          };
        })}
        onOpen={(item) => item.canPreview && onOpen(item.id)}
        onPreview={(item) => item.canPreview && onOpen(item.id)}
        onRefresh={() => setRevision((value) => value + 1)}
        onDownload={(item) => {
          const { resourceId, versionRef } = item.row.payload;
          return resourceId && versionRef
            ? downloadSessionResource(item.row.item.sessionId, resourceId, versionRef)
            : undefined;
        }}
        error={failed ? '部分文件信息无法读取，请刷新重试。' : undefined}
        toolbar={onClose ? <ArtifactCloseButton onClose={onClose} /> : undefined}
      />
    </section>
  );
}
