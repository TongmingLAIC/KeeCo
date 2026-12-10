import { useCallback } from 'react';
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

/** Shared by Files dialogs and conversation tabs; hosts supply only their surrounding chrome. */
export function FilePreviewContent({
  entry,
  onClose,
  onFailure,
  registerCloseGuard,
  actionsContainer,
  readBlob,
  purpose = 'file'
}: {
  purpose?: 'input' | 'file';
  readBlob?: (signal: AbortSignal) => Promise<Blob>;
  entry: FileEntry;
  onClose: () => void;
  onFailure: (message: string) => void;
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
    />
  );
}
