import { Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { fileEditorFor } from '../plugins/filePreviews';
import {
  readAgentAttachmentBlob,
  readCatalogAttachmentBlob
} from '../../shared/api/agentAttachments';
import {
  FileVisualPreview,
  filePreviewKind
} from '../../components/advanced/resourceDocument/FileVisualPreview';
import type { FileEntry } from './FileEntries';
import { LocalTextPreview } from './LocalTextPreview';

export function filePreviewPresentation(entry: FileEntry) {
  const kind = filePreviewKind(entry.name, entry.mediaType);
  // A directory snippet is not a document session. Mutable documents always
  // open through their owner/editor, including Markdown with a preview field.
  const inlineSource = false;
  const editor = fileEditorFor(entry, kind);
  return {
    kind,
    inlineSource,
    editor: Boolean(editor),
    opensDocument: editor?.opensDocument === true,
    editorView: editor?.View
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
      entry.localDigest,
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
    failure?: { message: string; access: FileAccessFailure | undefined; retry: boolean };
  }>();
  const onFailure = useCallback(
    (message: string, access?: FileAccessFailure, retry = true) => {
      setResult({ identity, failure: { message, access, retry } });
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
  actions,
  actionsContainer,
  readBlob,
  purpose = 'file'
}: {
  purpose?: 'input' | 'file';
  readBlob?: (signal: AbortSignal) => Promise<Blob>;
  entry: FileEntry;
  onClose: () => void;
  onFailure: (message: string, access?: FileAccessFailure, retry?: boolean) => void;
  onRead?: () => void;
  registerCloseGuard?: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
  actionsContainer?: HTMLElement | null;
  actions?: ReactNode;
}) {
  const { inlineSource, editorView: Editor, kind } = filePreviewPresentation(entry);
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
  if (
    entry.kind === 'attachment' &&
    localFile &&
    !readBlob &&
    purpose === 'file' &&
    ['text', 'markdown', 'html', 'table'].includes(kind)
  )
    return (
      <LocalTextPreview
        entry={entry}
        registerCloseGuard={registerCloseGuard}
        actions={actions}
        onRead={onRead}
        onFailure={onFailure}
      />
    );
  return Editor && !readBlob ? (
    <Suspense
      fallback={
        <ContentState layout="fill" loadingSize={40} busy title={interfaceCopy('正在读取文件…')} />
      }
    >
      <Editor
        entry={entry}
        purpose={purpose}
        onClose={onClose}
        registerCloseGuard={registerCloseGuard}
        actionsContainer={actionsContainer}
        onFailure={onFailure}
      />
    </Suspense>
  ) : (
    <FileVisualPreview
      sourceKey={`${entry.kind}:${entry.id}:${entry.version ?? entry.updatedAt ?? ''}`}
      name={entry.name}
      mediaType={entry.mediaType}
      sizeBytes={entry.sizeBytes}
      loadBlob={loadBlob}
      actions={actions}
      onFailure={onFailure}
      onRead={onRead}
    />
  );
}
