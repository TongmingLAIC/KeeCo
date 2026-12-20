import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useCatalogClipboard } from './FileCatalogClipboard';
import { apiQuery } from '@keeco/shared/api';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Input, Modal, type MenuProps } from '@keeco/components/basic';
import { IconButton } from '@keeco/components/basic/Controls';
import { FolderOpen, FolderPlus, FilePlus } from 'lucide-react';
import {
  FileNavigator,
  type ExplorerEntry
} from '@keeco/components/advanced/fileExplorer/FileNavigator';
import { readFileDirectory, type FileEntry } from './FileEntries';
import {
  useFileBrowserNavigation,
  useFileOpen,
  fileEntryKey
} from '../../shared/pluginUI/fileNavigation';
import { FILE_CATALOG_CHANGED, useFileCatalogOperation } from './fileCatalogOperations';
import { downloadFileEntry } from '@keeco/plugins/documents/client/FileDownloadButton';
import type { FileSystemAction } from './FileSystemExplorer';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { fileNavigationOwner } from '@keeco/components/advanced/fileExplorer/fileNavigationStorage';

type Entry = ExplorerEntry & { file: FileEntry; parentPath?: string };
const treeEntry = (file: FileEntry): Entry => ({
  key: fileEntryKey(file),
  name: file.name,
  mediaType: file.mediaType,
  folder: file.kind === 'folder',
  file
});
type ReadingFile = Pick<FileEntry, 'kind' | 'id'> & { parentId?: string | null | undefined };
export function PersonalFileTree({
  readingFile,
  previewEntry,
  onPreview,
  onDismissPreview
}: {
  readingFile?: ReadingFile;
  previewEntry?: FileEntry | undefined;
  onPreview?: (entry: FileEntry, parentPath: string) => void;
  onDismissPreview?: () => void;
} = {}) {
  useInterfaceLanguage();
  const readOnly = useFileReadOnlyPresentation();
  const scope = fileNavigationOwner(useContext(AuthContext)?.user);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const folderId = params.get('folderId') ?? '';
  const open = useFileOpen();
  const navigation = useFileBrowserNavigation();
  const operation = useFileCatalogOperation();
  const [revision, setRevision] = useState(0);
  const [reveal, setReveal] = useState<Entry[]>([]);
  const [ready, setReady] = useState(false);
  const canEdit = ready && !readOnly && !readingFile;
  const [dialog, setDialog] = useState<{
    action: FileSystemAction;
    entry?: Entry;
    parentId: string | null;
  }>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [clipboard, setClipboard] = useCatalogClipboard();
  const working = useRef(false);
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener(FILE_CATALOG_CHANGED, refresh);
    return () => window.removeEventListener(FILE_CATALOG_CHANGED, refresh);
  }, []);
  const load = useCallback(async (parent: Entry | null, signal: AbortSignal) => {
    const entries: Entry[] = [];
    for (let offset = 0; ;) {
      const result = await readFileDirectory(parent?.file.id ?? '', offset, signal).catch(
        (reason) => {
          if (!signal.aborted && !parent) setReady(false);
          throw reason;
        }
      );
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!parent) setReady(result.directoriesReady && result.access?.manage !== false);
      const parentPath = parent?.pathLabel ?? interfaceCopy('会话产物');
      entries.push(
        ...result.data.map((file) => ({
          ...treeEntry({ ...file, parentId: file.parentId ?? parent?.file.id ?? null }),
          parentPath,
          pathLabel: parentPath + ' / ' + file.name
        }))
      );
      if (!result.hasMore) break;
      if (!result.data.length || offset >= 100000)
        throw new Error(interfaceCopy('目录过大，无法完整读取'));
      offset += result.data.length;
    }
    return { entries };
  }, []);
  const activeFile = readingFile ?? navigation?.activeFile ?? previewEntry;
  const activeId = activeFile?.id;
  const activeKind = activeFile?.kind;
  const parentId = activeFile?.parentId;
  const [resolvedParent, setResolvedParent] = useState<{
    id: string;
    kind: string;
    parent: string;
  }>();
  const resolveParent = !!readingFile && parentId === undefined;
  useEffect(() => {
    if (!resolveParent || !activeId || !activeKind) return;
    const controller = new AbortController();
    void apiQuery<FileEntry>('/api/v1/files/entry', {
      query: { kind: activeKind, id: activeId },
      signal: controller.signal
    })
      .then((entry) => {
        if (!controller.signal.aborted && entry.id === activeId && entry.kind === activeKind)
          setResolvedParent({ id: activeId, kind: activeKind, parent: entry.parentId ?? '' });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResolvedParent(undefined);
      });
    return () => controller.abort();
  }, [resolveParent, activeId, activeKind, revision]);
  const knownParent =
    resolvedParent && resolvedParent.id === activeId && resolvedParent.kind === activeKind
      ? resolvedParent.parent
      : undefined;
  const currentParent = activeFile ? (parentId ?? knownParent ?? '') : folderId;
  function manageFolder(id: string) {
    const params = new URLSearchParams({ section: 'self' });
    if (id) params.set('folderId', id);
    navigate('/files?' + params);
  }
  useEffect(() => {
    const controller = new AbortController();
    void readFileDirectory(currentParent, 0, controller.signal)
      .then((directory) => {
        if (!controller.signal.aborted)
          setReveal(
            directory.ancestors.map((folder) =>
              treeEntry({
                ...folder,
                kind: 'folder',
                mediaType: '',
                sizeBytes: 0,
                version: null,
                updatedAt: ''
              })
            )
          );
      })
      .catch(() => {
        /* The tree's directory loader exposes unavailable folders. */
      });
    return () => controller.abort();
  }, [currentParent, revision]);
  function ask(
    action: FileSystemAction,
    entry?: Entry,
    parentId: string | null = folderId || null
  ) {
    if (!canEdit) return;
    setError('');
    setName(
      action === 'rename'
        ? entry!.name
        : action === 'create-file'
          ? interfaceCopy('新建文本文件.txt')
          : interfaceCopy('新建文件夹')
    );
    setDialog({ action, entry, parentId });
  }
  async function run(
    action: FileSystemAction,
    entry?: Entry,
    parentId?: string | null,
    value?: string
  ) {
    if (!canEdit || working.current) return false;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      return await operation(action, entry?.file, parentId, value);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : interfaceCopy('文件操作失败'));
      return false;
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function paste(destination: string | null) {
    if (!clipboard || working.current) return;
    const source = clipboard;
    for (const [index, file] of source.items.entries()) {
      if (!(await run(source.cut ? 'move' : 'copy', treeEntry(file), destination))) {
        if (index)
          setClipboard((current) =>
            current === source ? { ...source, items: source.items.slice(index) } : current
          );
        return;
      }
    }
    if (source.cut) setClipboard((current) => (current === source ? undefined : current));
  }
  function menu(entry: Entry | null, parent: Entry | null): MenuProps['items'] {
    const destination = entry?.folder ? entry.file.id : (parent?.file.id ?? null);
    return [
      ...(readingFile && (!entry || entry.folder)
        ? [
            {
              key: 'manage-folder',
              label: interfaceCopy('在资料中管理'),
              onClick: () => manageFolder(destination ?? '')
            }
          ]
        : []),
      ...(entry && !entry.folder
        ? [
            {
              key: 'open',
              label: interfaceCopy('打开'),
              onClick: () => {
                void open?.(entry.file);
              }
            }
          ]
        : []),
      ...(canEdit
        ? [
            {
              key: 'new-folder',
              label: interfaceCopy('新建文件夹'),
              onClick: () => ask('create-folder', undefined, destination)
            },
            {
              key: 'new-file',
              label: interfaceCopy('新建文本文件'),
              onClick: () => ask('create-file', undefined, destination)
            },
            { type: 'divider' as const },
            ...(entry
              ? [
                  {
                    key: 'rename',
                    label: interfaceCopy('重命名'),
                    extra: 'F2',
                    onClick: () => ask('rename', entry)
                  },
                  {
                    key: 'cut',
                    label: interfaceCopy('剪切'),
                    onClick: () => setClipboard({ items: [entry.file], cut: true })
                  },
                  {
                    key: 'copy',
                    label: interfaceCopy('复制'),
                    onClick: () => setClipboard({ items: [entry.file], cut: false })
                  }
                ]
              : []),
            {
              key: 'paste',
              label: interfaceCopy('粘贴'),
              disabled: !clipboard,
              onClick: () => void paste(destination)
            },
            ...(entry
              ? [
                  {
                    key: 'delete',
                    label: interfaceCopy('删除'),
                    danger: true,
                    onClick: () => ask('delete', entry)
                  }
                ]
              : [])
          ]
        : []),
      ...(entry && !entry.folder
        ? [
            {
              key: 'download',
              label: interfaceCopy('下载'),
              onClick: () => {
                void downloadFileEntry(entry.file).catch((reason) => setError(String(reason)));
              }
            }
          ]
        : [])
    ];
  }
  const selectedKey = useMemo(
    () => (activeFile ? fileEntryKey(activeFile) : folderId ? `folder:${folderId}` : undefined),
    [activeFile, folderId]
  );
  return (
    <>
      <FileNavigator
        browseOnClick
        rootLabel={interfaceCopy('会话产物')}
        onRoot={
          readingFile
            ? undefined
            : () => {
                onDismissPreview?.();
                navigation?.showDirectory();
                manageFolder('');
              }
        }
        label={interfaceCopy('会话产物')}
        expansionScope={scope ? JSON.stringify([scope, 'files']) : undefined}
        load={load}
        revision={revision}
        selectedKey={selectedKey}
        reveal={reveal}
        onOpen={(entry, preview) => {
          if (preview && onPreview) {
            navigation?.showDirectory();
            onPreview(entry.file, entry.parentPath ?? interfaceCopy('会话产物'));
          } else {
            onDismissPreview?.();
            void open?.(entry.file);
          }
        }}
        onFolder={
          readingFile
            ? undefined
            : (entry) => {
                onDismissPreview?.();
                navigation?.showDirectory();
                const next = new URLSearchParams(params);
                next.set('section', 'self');
                next.delete('fileId');
                next.delete('fileKind');
                next.set('folderId', entry.file.id);
                setParams(next);
              }
        }
        menu={menu}
        onRename={canEdit ? (entry) => ask('rename', entry) : undefined}
        onDelete={canEdit ? (entry) => ask('delete', entry) : undefined}
        onClipboard={
          canEdit
            ? (action, entry, parent) => {
                if ((action === 'copy' || action === 'cut') && entry)
                  setClipboard({ items: [entry.file], cut: action === 'cut' });
                if (action === 'paste')
                  void paste(entry?.folder ? entry.file.id : (parent?.file.id ?? null));
              }
            : undefined
        }
        onMove={
          canEdit
            ? async (entry, parent) => {
                await run('move', entry, parent?.file.id ?? null);
              }
            : undefined
        }
        toolbar={(selected, parent) => {
          const destination = selected
            ? selected.folder
              ? selected.file.id
              : (parent?.file.id ?? null)
            : currentParent || null;
          return readingFile ? (
            <IconButton
              label={interfaceCopy('在资料中管理')}
              icon={<FolderOpen size={16} />}
              onClick={() => manageFolder(destination ?? '')}
            />
          ) : (
            canEdit && (
              <>
                <IconButton
                  label={interfaceCopy('新建文本文件')}
                  icon={<FilePlus size={15} />}
                  onClick={() => ask('create-file', undefined, destination)}
                />
                <IconButton
                  label={interfaceCopy('新建文件夹')}
                  icon={<FolderPlus size={15} />}
                  onClick={() => ask('create-folder', undefined, destination)}
                />
              </>
            )
          );
        }}
      />
      {error && !dialog && (
        <StatusNotice as="p" tone="error" role="alert" className="file-navigator-error">
          {error}
        </StatusNotice>
      )}
      <Modal
        open={canEdit && Boolean(dialog)}
        overlaySize="compact"
        title={
          dialog?.action === 'delete'
            ? interfaceCopy('删除“{{v0}}”？', { v0: dialog.entry?.name })
            : dialog?.action === 'rename'
              ? interfaceCopy('重命名')
              : dialog?.action === 'create-file'
                ? interfaceCopy('新建文本文件')
                : interfaceCopy('新建文件夹')
        }
        okText={dialog?.action === 'delete' ? interfaceCopy('删除') : interfaceCopy('确定')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        okButtonProps={{
          danger: dialog?.action === 'delete',
          disabled: busy || (dialog?.action !== 'delete' && (!name.trim() || /[/\\]/.test(name)))
        }}
        onCancel={() => {
          if (!busy) setDialog(undefined);
        }}
        onOk={async () => {
          if (dialog && (await run(dialog.action, dialog.entry, dialog.parentId, name.trim())))
            setDialog(undefined);
        }}
      >
        {dialog?.action === 'delete' ? (
          <p>{interfaceCopy('该项目及文件夹中的内容将被删除。')}</p>
        ) : (
          <Input
            aria-label={interfaceCopy('文件名称')}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.target.select()}
          />
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </>
  );
}
