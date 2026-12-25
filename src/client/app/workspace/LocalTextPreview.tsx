import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Pencil, RefreshCw, X } from 'lucide-react';
import { App, Button, IconButton, StatusNotice } from '@keeco/components/basic';
import CodeEditor from '@keeco/components/advanced/CodeEditor';
import { useFileEditingState } from '@keeco/components/advanced/FileEditingState';
import {
  FileModeSwitch,
  FileSaveControls,
  FileControls,
  type FileViewMode
} from '@keeco/components/advanced/FileControls';
import {
  FileVisualPreview,
  FileTextPreview,
  filePreviewKind
} from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { readCatalogAttachmentBlob } from '@keeco/shared/api/agentAttachments';
import { readLocalFileEntry, saveLocalFileText } from '@keeco/shared/api/localCatalog';
import type { FileEntry } from '@keeco/shared/api/types/files';
import type { FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { sourceLanguage } from '@keeco/shared/domain/sourceLanguage';
import { FILE_CATALOG_CHANGED } from '@keeco/shared/host/fileCatalogEvents';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

type Draft = { initial: string; text: string; digest: string; lineEnding: string };
type Props = {
  entry: FileEntry;
  original?: {
    load(signal: AbortSignal): Promise<FileEntry>;
    save(
      digest: string,
      text: string,
      signal: AbortSignal
    ): Promise<{ localDigest: string; sizeBytes: number }>;
  };
  onFailure?: (message: string, access?: FileAccessFailure, retry?: boolean) => void;
  onRead?: (() => void) | undefined;
  registerCloseGuard?:
    ((guard: (() => boolean | Promise<boolean>) | undefined) => void) | undefined;
  actions?: ReactNode;
};

export function LocalTextPreview(props: Props) {
  return <LocalTextEditor key={JSON.stringify([!!props.original, props.entry.id])} {...props} />;
}

function LocalTextEditor({
  entry,
  onFailure,
  onRead,
  registerCloseGuard,
  actions,
  original
}: Props) {
  const { modal } = App.useApp();
  const readOnly = useFileReadOnlyPresentation() && !original;
  const kind = filePreviewKind(entry.name, entry.mediaType);
  const switchable = ['markdown', 'html', 'table'].includes(kind);
  const [mode, setMode] = useState<FileViewMode>(original || switchable ? 'preview' : 'source');
  const [loaded, setLoaded] = useState<{ source: FileEntry; file: FileEntry }>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  const file =
    loaded &&
    loaded.source.localDigest === entry.localDigest &&
    loaded.source.updatedAt === entry.updatedAt &&
    loaded.source.preview === entry.preview &&
    loaded.source.name === entry.name
      ? loaded.file
      : entry;
  const dirty = Boolean(draft && draft.text !== draft.initial);
  const editable = !readOnly && !!file.localDigest && typeof file.preview === 'string';
  const editing = mode === 'source';
  useFileEditingState(dirty || busy);
  useEffect(() => {
    if (editable) onRead?.();
  }, [editable, onRead]);
  useEffect(() => () => pending.current?.abort(), []);

  const loadBlob = useCallback(
    async (signal: AbortSignal) => {
      // Restored tabs only carry identity and display metadata.
      if (!original && (file.kind !== 'attachment' || !file.localFile))
        throw new Error(interfaceCopy('来源返回的文件不匹配'));
      const source =
        !original && file.preview === undefined && !readOnly && (file.sizeBytes ?? 0) <= 1024 * 1024
          ? await readLocalFileEntry(file.id, signal)
          : file;
      signal.throwIfAborted();
      if (typeof source.preview !== 'string') {
        if (original) throw new Error(interfaceCopy('文件暂时无法读取'));
        return readCatalogAttachmentBlob(source, signal, 4 * 1024 * 1024);
      }
      if (source !== file) setLoaded({ source: entry, file: source });
      return new Blob([source.preview], { type: source.mediaType });
    },
    [entry, file, original, readOnly]
  );

  const canDiscard = useCallback(
    async (reload = false) => {
      if (pending.current) return false;
      return (
        !dirty ||
        Boolean(
          await modal.confirm({
            title: interfaceCopy(
              reload ? '放弃未保存的修改并重新读取文件？' : '放弃未保存的文件修改？'
            ),
            okText: interfaceCopy('放弃修改'),
            cancelText: interfaceCopy('继续编辑')
          })
        )
      );
    },
    [dirty, modal]
  );

  useLayoutEffect(() => {
    if (!draft) return;
    registerCloseGuard?.(canDiscard);
    return () => registerCloseGuard?.(undefined);
  }, [registerCloseGuard, canDiscard, draft !== undefined]);

  async function reload() {
    if (!(await canDiscard(true)) || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const latest = original
        ? await original.load(controller.signal)
        : await readLocalFileEntry(entry.id, controller.signal);
      if (controller.signal.aborted) return;
      if (latest.id !== entry.id || typeof latest.preview !== 'string')
        throw new Error(interfaceCopy('读取失败，当前修改仍保留。'));
      setLoaded({ source: entry, file: latest });
      setDraft(undefined);
      if (original) setMode('preview');
      setConflict(false);
      setError('');
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : interfaceCopy('文件暂时无法读取'));
    } finally {
      pending.current = undefined;
      setBusy(false);
    }
  }

  async function save() {
    if (!draft || !dirty || pending.current || conflict || !editable) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const text = draft.text.replace(/\n/g, draft.lineEnding);
      const { localDigest, sizeBytes } = original
        ? await original.save(draft.digest, text, controller.signal)
        : await saveLocalFileText(entry.id, draft.digest, text, controller.signal);
      if (controller.signal.aborted) return;
      setLoaded({ source: entry, file: { ...file, localDigest, sizeBytes, preview: text } });
      setDraft(undefined);
      if (original) setMode('preview');
      setError('');
      if (!original) window.dispatchEvent(new Event(FILE_CATALOG_CHANGED));
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason && typeof reason === 'object' && 'status' in reason && reason.status === 409) {
        setConflict(true);
        setError(interfaceCopy('存在冲突，草稿已保留'));
      } else setError(reason instanceof Error ? reason.message : interfaceCopy('保存失败'));
    } finally {
      pending.current = undefined;
      setBusy(false);
    }
  }

  if (!editable && !draft) {
    return (
      <FileVisualPreview
        sourceKey={file.localDigest ?? entry.id}
        name={file.name}
        mediaType={file.mediaType}
        sizeBytes={file.sizeBytes}
        loadBlob={loadBlob}
        actions={actions}
        {...(onFailure ? { onFailure } : {})}
        onRead={onRead}
      />
    );
  }
  const value = draft?.text ?? file.preview!.replace(/\r\n?/g, '\n');
  return (
    <div
      className="file-editor"
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          void save();
        }
      }}
    >
      {original ? (
        <div className="file-visual-toolbar">
          {editing ? (
            <IconButton
              label={interfaceCopy('取消')}
              disabled={busy}
              onClick={async () => {
                if (conflict) return reload();
                if (!(await canDiscard())) return;
                setDraft(undefined);
                setMode('preview');
                setError('');
              }}
              icon={<X size={16} />}
            />
          ) : (
            <IconButton
              label={interfaceCopy('编辑源文件')}
              disabled={busy}
              onClick={() => setMode('source')}
              icon={<Pencil size={16} />}
            />
          )}
          <IconButton
            label={interfaceCopy('重新读取文件')}
            disabled={busy}
            onClick={reload}
            icon={<RefreshCw size={16} />}
          />
        </div>
      ) : switchable ? (
        <div className="file-visual-toolbar">
          <FileModeSwitch mode={mode} onChange={setMode} />
          {actions && <div className="file-visual-toolbar-end">{actions}</div>}
        </div>
      ) : null}
      {error && (
        <StatusNotice
          as="p"
          role="alert"
          tone="error"
          actions={
            !original && (
              <Button type="text" disabled={busy} onClick={reload}>
                {interfaceCopy('重新读取文件')}
              </Button>
            )
          }
        >
          {error}
        </StatusNotice>
      )}
      {(editing || draft) && (
        <div className="file-editor-body" hidden={!editing}>
          <CodeEditor
            language={sourceLanguage(entry.name)}
            value={value}
            options={{ ariaLabel: interfaceCopy('文件编辑器'), readOnly: busy || !editable }}
            onChange={(next) => {
              if (busy || !editable || next === undefined) return;
              const text = next.replace(/\r\n?/g, '\n');
              if (text === value) return;
              setDraft({
                initial: draft?.initial ?? value,
                text,
                lineEnding: draft?.lineEnding ?? file.preview!.match(/\r\n?|\n/)?.[0] ?? '\n',
                digest: draft?.digest ?? file.localDigest!
              });
            }}
          />
        </div>
      )}
      {!editing && (
        <div className="file-editor-body">
          <FileTextPreview name={entry.name} kind={kind} text={value} />
        </div>
      )}
      {dirty ? (
        <FileSaveControls busy={busy || conflict || !editable} onSave={save} />
      ) : !switchable && actions ? (
        <FileControls align="end" aria-label={interfaceCopy('文件操作')}>
          {actions}
        </FileControls>
      ) : null}
    </div>
  );
}
