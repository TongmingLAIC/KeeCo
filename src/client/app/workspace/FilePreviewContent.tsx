import { useCallback, useMemo, useState } from 'react';
import type { FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { OfficePreviewSurface } from '@keeco/plugins/documents/client/OfficePreview';
import { OfficeReadOnlyPreview } from '@keeco/plugins/documents/client/OfficeReadOnlyPreview';
import {
  readAgentAttachmentBlob,
  readCatalogAttachmentBlob
} from '../../shared/api/agentAttachments';
import {
  FileVisualPreview,
  filePreviewKind
} from '../../components/advanced/resourceDocument/FileVisualPreview';
import type { FileEntry } from './FileEntries';

export function filePreviewPresentation(entry: FileEntry) {
  const kind = filePreviewKind(entry.name, entry.mediaType);
  // A directory snippet is not a document session. Mutable documents always
  // open through their owner/editor, including Markdown with a preview field.
  const inlineSource = false;
  return {
    kind,
    inlineSource,
    office:
      entry.kind === 'document' ||
      (!entry.localFile && ['word', 'sheet', 'slides', 'html', 'pdf'].includes(kind))
  };
}

export function useFilePreviewRead(
  entry: FileEntry,
  source?: (signal: AbortSignal) => Promise<Blob>
) {
  const identity = useMemo(
    () => ({}),
    [
      entry.kind,
      entry.id,
      entry.version,
      entry.updatedAt,
      entry.name,
      entry.mediaType,
      entry.sizeBytes,
      source
    ]
  );
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    identity: object;
    failure?: { message: string; access: FileAccessFailure | undefined };
  }>();
  const onFailure = useCallback(
    (message: string, access?: FileAccessFailure) => {
      setResult({ identity, failure: { message, access } });
    },
    [identity]
  );
  const onRead = useCallback(() => setResult({ identity }), [identity]);
  return {
    attempt,
    onRead,
    onFailure,
    ready: result?.identity === identity && !result.failure,
    failure: result?.identity === identity ? result.failure : undefined,
    retry() {
      setResult(undefined);
      setAttempt((value) => value + 1);
    }
  };
}

/** Shared by Files dialogs and conversation tabs; hosts supply only their surrounding chrome. */
export function FilePreviewContent({
  entry,
  onClose,
  onFailure,
  onRead,
  registerCloseGuard,
  actionsContainer,
  readBlob,
  purpose = 'file'
}: {
  purpose?: 'input' | 'file';
  readBlob?: (signal: AbortSignal) => Promise<Blob>;
  entry: FileEntry;
  onClose: () => void;
  onFailure: (message: string, access?: FileAccessFailure) => void;
  onRead?: () => void;
  registerCloseGuard?: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
  actionsContainer?: HTMLElement | null;
}) {
  const { inlineSource, office } = filePreviewPresentation(entry);
  const { id, localFile } = entry;
  const loadBlob = useCallback(
    (signal: AbortSignal) =>
      readBlob
        ? readBlob(signal)
        : inlineSource
          ? Promise.resolve(new Blob([entry.preview!], { type: entry.mediaType }))
          : localFile
            ? readCatalogAttachmentBlob({ id, localFile }, signal, 100 * 1024 * 1024)
            : readAgentAttachmentBlob(id, signal, 100 * 1024 * 1024),
    [id, localFile, entry.mediaType, entry.preview, inlineSource, readBlob]
  );
  if (office && !readBlob && purpose === 'input') {
    return (
      <OfficeReadOnlyPreview
        documentId={entry.kind === 'document' ? entry.id : undefined}
        attachmentId={entry.kind === 'attachment' ? entry.id : undefined}
        name={entry.name}
        onLoadFailure={onFailure}
      />
    );
  }
  return office && !readBlob ? (
    <OfficePreviewSurface
      documentId={entry.kind === 'document' ? entry.id : undefined}
      attachmentId={entry.kind === 'attachment' ? entry.id : undefined}
      name={entry.name}
      onClose={onClose}
      agentEditing={false}
      registerCloseGuard={registerCloseGuard}
      actionsContainer={actionsContainer}
      onLoadFailure={onFailure}
      docked
    />
  ) : (
    <FileVisualPreview
      sourceKey={`${entry.kind}:${entry.id}:${entry.version ?? entry.updatedAt ?? ''}`}
      name={entry.name}
      mediaType={entry.mediaType}
      sizeBytes={entry.sizeBytes}
      loadBlob={loadBlob}
      onFailure={onFailure}
      onRead={onRead}
    />
  );
}
