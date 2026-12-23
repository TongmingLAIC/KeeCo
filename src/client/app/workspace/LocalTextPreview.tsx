import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pencil, RefreshCw, Save, X } from 'lucide-react';
import { App, IconButton, StatusNotice } from '@keeco/components/basic';
import CodeEditor from '@keeco/components/advanced/CodeEditor';
import { EditorActionBar } from '@keeco/components/advanced/EditorActionBar';
import { useFileEditingState } from '@keeco/components/advanced/FileEditingState';
import { FileTabActions } from '@keeco/components/advanced/FileTabActions';
import { FileVisualPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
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
  onFailure?: (message: string, access?: FileAccessFailure) => void;
  onRead?: (() => void) | undefined;
  registerCloseGuard?:
    ((guard: (() => boolean | Promise<boolean>) | undefined) => void) | undefined;
  actionsContainer?: HTMLElement | null | undefined;
};

export function LocalTextPreview(props: Props) {
  return <LocalTextEditor key={JSON.stringify([!!props.original, props.entry.id])} {...props} />;
}

function LocalTextEditor({
  entry,
  onFailure,
  onRead,
  registerCloseGuard,
  actionsContainer,
  original
}: Props) {
  const { modal } = App.useApp();
  const readOnly = useFileReadOnlyPresentation() && !original;
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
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
  useFileEditingState(dirty || busy);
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

  return (
    <>
      {actionsContainer === undefined && (
        <EditorActionBar ref={setToolbar} aria-label={interfaceCopy('文件操作')} />
      )}
      {(draft || editable) && (
        <FileTabActions container={actionsContainer === undefined ? toolbar : actionsContainer}>
          {draft ? (
            <>
              <IconButton
                label={interfaceCopy('保存')}
                title={interfaceCopy('保存 ⌘/Ctrl+S')}
                disabled={!dirty || busy || conflict || !editable}
                onClick={save}
                icon={<Save size={16} />}
              />
              <IconButton
                label={interfaceCopy('取消')}
                disabled={busy}
                onClick={async () => {
                  if (conflict) return reload();
                  if (!(await canDiscard())) return;
                  setDraft(undefined);
                  setError('');
                }}
                icon={<X size={16} />}
              />
            </>
          ) : (
            <IconButton
              label={interfaceCopy('编辑源文件')}
              disabled={busy}
              onClick={() => {
                if (file.preview === undefined || !file.localDigest) return;
                const text = file.preview.replace(/\r\n?/g, '\n');
                setDraft({
                  initial: text,
                  text,
                  lineEnding: file.preview.match(/\r\n?|\n/)?.[0] ?? '\n',
                  digest: file.localDigest
                });
              }}
              icon={<Pencil size={16} />}
            />
          )}
          <IconButton
            label={interfaceCopy('重新读取文件')}
            disabled={busy}
            onClick={reload}
            icon={<RefreshCw size={16} />}
          />
        </FileTabActions>
      )}
      {error && (
        <StatusNotice as="p" role="alert" tone="error">
          {error}
        </StatusNotice>
      )}
      {draft ? (
        <div
          style={{ height: '100%', minHeight: 0 }}
          onKeyDownCapture={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              void save();
            }
          }}
        >
          <CodeEditor
            language={sourceLanguage(entry.name)}
            value={draft.text}
            options={{ ariaLabel: interfaceCopy('文件编辑器'), readOnly: busy || !editable }}
            onChange={(value) => {
              if (busy || !editable || value === undefined) return;
              setDraft({ ...draft, text: value.replace(/\r\n?/g, '\n') });
            }}
          />
        </div>
      ) : (
        <FileVisualPreview
          sourceKey={file.localDigest ?? entry.id}
          name={file.name}
          mediaType={file.mediaType}
          sizeBytes={file.sizeBytes}
          loadBlob={loadBlob}
          {...(onFailure ? { onFailure } : {})}
          onRead={onRead}
        />
      )}
    </>
  );
}
