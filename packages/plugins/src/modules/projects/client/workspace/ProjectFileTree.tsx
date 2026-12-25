import { fileNavigationOwner } from '@keeco/components/advanced/fileExplorer/fileNavigationStorage';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ContentState } from '@keeco/components/basic/ContentState';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { useProjectFileClipboard } from './projectFileClipboard';
import { ProjectRecoveryPanel } from './ProjectRecoveryPanel';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Button, Input, Modal, copyTextToClipboard, type MenuProps } from '@keeco/components/basic';
import {
  ClipboardPaste,
  Copy,
  FilePlus,
  FolderPlus,
  GitBranch,
  Puzzle,
  Package,
  Pencil,
  Scissors,
  Search,
  SquareArrowOutUpRight,
  Trash2
} from 'lucide-react';
import {
  projectFilePathSchema,
  type ProjectMaterialView,
  type ProjectGitChange
} from '@keeco/contracts';
import type { ExplorerEntry } from '@keeco/components/advanced/fileExplorer/directoryEntries';
import { FileDirectoryNavigator } from '@keeco/components/advanced/fileExplorer/FileDirectoryNavigator';
import { FileSystemCreateMenu } from '@keeco/components/advanced/fileExplorer/FileSystemExplorer';
import {
  getProjectWorkspace,
  listProjectFiles,
  readProjectFile,
  writeProjectFile,
  removeProjectFile,
  observeProjectFileNode,
  createProjectDirectory,
  moveProjectFileNode,
  copyProjectFileNode,
  copyProjectFileToProject,
  removeProjectFileNode
} from '@keeco/plugins/projects/client/projectApi';
import { useEditorDraft } from '@keeco/shared/pluginUI/editorDraftStorage';
import { prepareProjectDraftMove } from './projectFileDraftMove';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import { ProjectFileQuickOpen } from './ProjectFileQuickOpen';
import { projectReferenceKey } from './useProjectReferences';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';

interface ProjectFileTreeProps {
  projectId: string;
  folderPath?: string | undefined;
  selectedPath?: string;
  archived?: boolean;
  previewContent?: ReactNode;
  onReturn?: () => void;
  references?: ProjectMaterialView[];
  directoryMenu?: MenuProps['items'];
  notice?: ReactNode;
}
const noReferences: ProjectMaterialView[] = [];
export function ProjectFileTree(props: ProjectFileTreeProps) {
  useInterfaceLanguage();
  return <ProjectFiles key={props.projectId} {...props} />;
}
function ProjectFiles({
  projectId,
  folderPath,
  selectedPath,
  archived = false,
  previewContent,
  onReturn,
  references = noReferences,
  directoryMenu,
  notice
}: ProjectFileTreeProps) {
  useInterfaceLanguage();
  const readOnly = useFileReadOnlyPresentation() || archived;
  const referenceFor = (entry: ExplorerEntry) =>
    references.find((item) => projectReferenceKey(item.id) === entry.key);
  const open = useProjectOpen();
  const { store } = useEditorDraft();
  const [revision, setRevision] = useState(0);
  const [quickOpen, setQuickOpen] = useState(false);
  const treeRoot = useRef<HTMLDivElement>(null);
  const [directory, setDirectory] = useState('');
  const [manifestProject, setManifestProject] = useState<string>();
  const [dialog, setDialog] = useState<
    | { action: 'create'; parent: string }
    | { action: 'folder'; parent: string }
    | { action: 'copy'; parent: string; path: string; revision: string }
    | { action: 'rename'; parent: string; path: string; revision: string }
    | { action: 'delete'; path: string; version?: number; revision?: string; folder: boolean }
  >();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [copiedPath, setCopiedPath] = useState('');
  const [busy, setBusy] = useState(false);
  const auth = useContext(AuthContext);
  const ownerScope = auth ? fileNavigationOwner(auth.user) : store.scope;
  const clipboardScope = ownerScope ?? null;
  const [transfer, setTransfer] = useProjectFileClipboard(clipboardScope);
  const [transferLoading, setTransferLoading] = useState<'cut' | 'copy' | false>(false);
  const transferSequence = useRef(0);
  const transferRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    ++transferSequence.current;
    if (transferRequest.current) {
      transferRequest.current.abort();
      transferRequest.current = null;
      working.current = false;
      setBusy(false);
      setTransferLoading(false);
    }
    setDialog(undefined);
  }, [store.scope]);
  const working = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      transferRequest.current?.abort();
    };
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'p' ||
        !treeRoot.current ||
        treeRoot.current.closest('[hidden], [aria-hidden="true"]') ||
        [...document.querySelectorAll('[role="dialog"]')].some(
          (dialog) => dialog.getClientRects().length > 0
        )
      )
        return;
      event.preventDefault();
      setQuickOpen(true);
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  useEffect(() => {
    if (selectedPath !== undefined) {
      setDirectory(
        !selectedPath.startsWith('/reference/') && selectedPath.includes('/')
          ? selectedPath.slice(0, selectedPath.lastIndexOf('/'))
          : ''
      );
    }
  }, [selectedPath]);
  const newPath =
    dialog && dialog.action !== 'delete'
      ? dialog.parent
        ? `${dialog.parent}/${name.trim()}`
        : name.trim()
      : '';
  const validName = projectFilePathSchema.safeParse(newPath).success;
  const changed = () =>
    window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: projectId }));
  function create(parent: string, folder = false) {
    if (working.current) return;
    setError('');
    setName('');
    setDialog({ action: folder ? 'folder' : 'create', parent });
  }
  async function prepareDelete(entry: ExplorerEntry) {
    if (working.current || !open?.beforeFileChange) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (!(await open.beforeFileChange(projectId, entry.key)) || !mounted.current) return;
      if (entry.folder) {
        const current = await observeProjectFileNode(projectId, entry.key);
        if (mounted.current)
          setDialog({
            action: 'delete',
            path: entry.key,
            revision: current.revision,
            folder: true
          });
      } else {
        const current = await readProjectFile(projectId, entry.key);
        if (mounted.current)
          setDialog({
            action: 'delete',
            path: entry.key,
            version: current.file.version,
            folder: false
          });
      }
    } catch (reason) {
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : interfaceCopy('文件读取失败'));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function prepareRename(entry: ExplorerEntry) {
    if (working.current || !open?.fileMoved) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const current = await observeProjectFileNode(projectId, entry.key);
      if (!mounted.current) return;
      setName(entry.name);
      setDialog({
        action: 'rename',
        path: entry.key,
        parent: entry.key.includes('/') ? entry.key.slice(0, entry.key.lastIndexOf('/')) : '',
        revision: current.revision
      });
    } catch (reason) {
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : interfaceCopy('文件读取失败'));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function move(path: string, destination: string, revision: string) {
    if (path === destination) return;
    if (
      !open?.beforeFileChange ||
      !open.fileMoved ||
      !(await open.beforeFileChange(projectId, path)) ||
      !mounted.current
    )
      return false;
    const drafts = prepareProjectDraftMove(store.scope, projectId, path, destination);
    try {
      await moveProjectFileNode(projectId, path, destination, revision);
    } catch (reason) {
      drafts.rollback();
      throw reason;
    }
    if (mounted.current) {
      setDirectory((current) =>
        current === path || current.startsWith(path + '/')
          ? destination + current.slice(path.length)
          : current
      );
      open.fileMoved(projectId, path, destination);
    }
    drafts.commit();
    return true;
  }
  async function drop(entry: ExplorerEntry, parent: ExplorerEntry | null) {
    if (working.current) return;
    const destination = parent ? `${parent.key}/${entry.name}` : entry.name;
    if (destination === entry.key) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const current = await observeProjectFileNode(projectId, entry.key);
      await move(entry.key, destination, current.revision);
    } catch (reason) {
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : interfaceCopy('移动失败'));
    } finally {
      changed();
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function cancelTransfer() {
    ++transferSequence.current;
    if (transferRequest.current) {
      transferRequest.current.abort();
      transferRequest.current = null;
      working.current = false;
      setBusy(false);
      setTransferLoading(false);
    }
    setTransfer(undefined);
  }
  async function prepareTransfer(entry: ExplorerEntry, action: 'cut' | 'copy' = 'cut') {
    if (working.current || (action === 'cut' && (!open?.beforeFileChange || !open.fileMoved)))
      return;
    const sequence = ++transferSequence.current;
    const controller = new AbortController();
    transferRequest.current = controller;
    setTransfer(undefined);
    setTransferLoading(action);
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const observed = await observeProjectFileNode(projectId, entry.key, controller.signal);
      if (mounted.current && sequence === transferSequence.current)
        setTransfer({ projectId, entry, revision: observed.revision, action });
    } catch (reason) {
      if (mounted.current && sequence === transferSequence.current)
        setError(
          reason instanceof Error
            ? reason.message
            : interfaceCopy('无法准备文件操作，请刷新文件列表')
        );
    } finally {
      if (transferRequest.current === controller) {
        transferRequest.current = null;
        working.current = false;
        if (mounted.current) {
          setBusy(false);
          setTransferLoading(false);
        }
      }
    }
  }
  const pastePath = (parent: string) =>
    transfer ? (parent ? `${parent}/${transfer.entry.name}` : transfer.entry.name) : '';
  const canPaste = (parent: string) =>
    Boolean(
      transfer &&
      (transfer.projectId !== projectId
        ? transfer.action === 'copy'
        : (transfer.action === 'copy' || pastePath(parent) !== transfer.entry.key) &&
          parent !== transfer.entry.key &&
          !(transfer.entry.folder && parent.startsWith(`${transfer.entry.key}/`)))
    );
  async function paste(parent: string) {
    if (working.current || !transfer || !canPaste(parent)) return;
    const pending = transfer;
    if (
      pending.action === 'copy' &&
      pending.projectId === projectId &&
      pastePath(parent) === pending.entry.key
    ) {
      const dot = pending.entry.folder ? -1 : pending.entry.name.lastIndexOf('.');
      setName(
        dot > 0
          ? interfaceCopy('{{v0}} 副本{{v1}}', {
              v0: pending.entry.name.slice(0, dot),
              v1: pending.entry.name.slice(dot)
            })
          : interfaceCopy('{{v0}} 副本', { v0: pending.entry.name })
      );
      setError('');
      setDialog({ action: 'copy', parent, path: pending.entry.key, revision: pending.revision });
      return;
    }
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (pending.action === 'copy' && pending.projectId !== projectId) {
        await copyProjectFileToProject(
          pending.projectId,
          pending.entry.key,
          projectId,
          pastePath(parent),
          pending.revision
        );
      } else if (pending.action === 'copy') {
        await copyProjectFileNode(
          projectId,
          pending.entry.key,
          pastePath(parent),
          pending.revision
        );
      } else if (await move(pending.entry.key, pastePath(parent), pending.revision))
        setTransfer((current) => (current === pending ? undefined : current));
    } catch (reason) {
      if (mounted.current) {
        setTransfer((current) => (current === pending ? undefined : current));
        setError(
          interfaceCopy('{{v0}}；请刷新核对后重新{{v1}}。', {
            v0: reason instanceof Error ? reason.message : interfaceCopy('文件操作失败'),
            v1: pending.action === 'cut' ? interfaceCopy('剪切') : interfaceCopy('复制')
          })
        );
      }
    } finally {
      changed();
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function submit() {
    if (!dialog || working.current) return;
    if (dialog.action !== 'delete' && !validName) return;
    if (dialog.action === 'copy' && newPath === dialog.path) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (dialog.action === 'create') {
        const path = newPath;
        await writeProjectFile(projectId, path, '', 0);
        if (mounted.current) open?.openProjectFile(projectId, path, { preview: false });
      } else if (dialog.action === 'folder') {
        await createProjectDirectory(projectId, newPath);
      } else if (dialog.action === 'copy') {
        await copyProjectFileNode(projectId, dialog.path, newPath, dialog.revision);
      } else if (dialog.action === 'rename') {
        if ((await move(dialog.path, newPath, dialog.revision)) === false) return;
      } else {
        if (
          !open?.beforeFileChange ||
          !(await open.beforeFileChange(projectId, dialog.path)) ||
          !mounted.current
        )
          return;
        if (dialog.folder) await removeProjectFileNode(projectId, dialog.path, dialog.revision!);
        else await removeProjectFile(projectId, dialog.path, dialog.version!);
        if (mounted.current) {
          const path = dialog.path;
          setDirectory((current) =>
            current === path || current.startsWith(path + '/')
              ? path.split('/').slice(0, -1).join('/')
              : current
          );
          open?.fileRemoved?.(projectId, path);
        }
      }
      changed();
      if (mounted.current) setDialog(undefined);
    } catch (reason) {
      changed();
      if (mounted.current) {
        if (dialog.action === 'copy') {
          setTransfer(undefined);
          setDialog(undefined);
          setError(
            interfaceCopy('{{v0}}；请刷新核对后重新复制。', {
              v0: reason instanceof Error ? reason.message : interfaceCopy('复制失败')
            })
          );
        } else setError(reason instanceof Error ? reason.message : interfaceCopy('文件操作失败'));
      }
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const changes = useRef<ProjectGitChange[]>([]);
  const [gitRevision, setGitRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    // File navigation must remain available while optional Git status is unavailable.
    void getProjectWorkspace(projectId, controller.signal)
      .then((result) => result.status.changes ?? [])
      .catch(() => [])
      .then((nextChanges) => {
        if (controller.signal.aborted) return;
        if (JSON.stringify(changes.current) !== JSON.stringify(nextChanges)) {
          changes.current = nextChanges;
          setGitRevision((value) => value + 1);
        }
      });
    return () => controller.abort();
  }, [projectId, revision]);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setRevision((value) => value + 1);
    };
    window.addEventListener('keeco-project-files-changed', changed);
    return () => window.removeEventListener('keeco-project-files-changed', changed);
  }, [projectId]);
  const load = useCallback(
    async (parent: ExplorerEntry | null, signal: AbortSignal, cursor?: string) => {
      const result = await listProjectFiles(projectId, parent?.key ?? '', cursor, signal);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!parent) {
        if (
          result.entries.some((entry) => entry.name === 'keeco.yaml' && entry.kind !== 'directory')
        )
          setManifestProject(projectId);
        else if (!cursor) setManifestProject(undefined);
      }
      return {
        entries: [
          ...result.entries.map((entry) => {
            const path = parent ? `${parent.key}/${entry.name}` : entry.name;
            const change = changes.current.find((item) => item.path === path);
            const descendant =
              entry.kind === 'directory' &&
              changes.current.some((item) => item.path.startsWith(`${path}/`));
            return {
              key: path,
              name: entry.name,
              pathLabel: path,
              sizeBytes: entry.sizeBytes,
              folder: entry.kind === 'directory',
              badge: change?.conflicted
                ? '!'
                : change?.untracked
                  ? 'U'
                  : change?.status.trim() || (descendant ? '•' : ''),
              badgeLabel: change?.conflicted
                ? interfaceCopy('存在合并冲突')
                : change?.untracked
                  ? interfaceCopy('未跟踪')
                  : descendant
                    ? interfaceCopy('目录包含变更')
                    : change
                      ? interfaceCopy('Git 状态 {{v0}}', { v0: change.status })
                      : ''
            };
          }),
          ...(parent || cursor
            ? []
            : references.map((item) => ({
                key: projectReferenceKey(item.id),
                name: item.title,
                folder: false,
                readOnly: true,
                badge: interfaceCopy('项目参考'),
                pathLabel: interfaceCopy('{{v0}} · 固定 v{{v1}}', {
                  v0: item.title,
                  v1: item.pinnedVersion
                }),
                badgeLabel: interfaceCopy('项目参考 · 固定 v{{v0}}{{v1}}', {
                  v0: item.pinnedVersion,
                  v1:
                    item.source === 'revised'
                      ? item.currentVersion === null
                        ? interfaceCopy(' · 已有新版本')
                        : interfaceCopy(' · 已有新版本 v{{v2}}', { v2: item.currentVersion })
                      : item.source === 'missing'
                        ? interfaceCopy(' · 来源已删除')
                        : ''
                })
              })))
        ],
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
        ...(result.truncated && !result.nextCursor
          ? { notice: interfaceCopy('目录超过 2000 项，当前仅显示前 2000 项') }
          : {})
      };
    },
    [projectId, references]
  );
  const directoryPath = useMemo(() => {
    const parts = directory ? directory.split('/') : [];
    return parts.map((name, index) => ({
      name,
      key: parts.slice(0, index + 1).join('/'),
      folder: true
    }));
  }, [directory]);
  return (
    <div ref={treeRoot} className="project-directory-tree" style={{ display: 'contents' }}>
      <ProjectFileQuickOpen
        projectId={projectId}
        open={quickOpen}
        onClose={() => setQuickOpen(false)}
        selectedPath={selectedPath}
        references={references}
      />
      <FileDirectoryNavigator
        directoryPath={directoryPath}
        preview={previewContent}
        onReturn={onReturn}
        label={interfaceCopy('项目文件')}
        root={
          folderPath
            ? {
                name: folderPath.split(/[\\/]/).filter(Boolean).at(-1) ?? folderPath,
                title: folderPath
              }
            : undefined
        }
        notice={
          <>
            {!readOnly && <ProjectRecoveryPanel projectId={projectId} revision={revision} />}
            {notice}
            {(transfer || transferLoading) && (
              <StatusNotice as="div" tone="loading" role="status">
                <span title={transfer?.entry.key}>
                  {transfer
                    ? transfer.action === 'cut'
                      ? interfaceCopy('已剪切 {{v0}}{{v1}}', {
                          v0: transfer.entry.name,
                          v1:
                            transfer.projectId !== projectId
                              ? interfaceCopy('（请在源项目内粘贴）')
                              : ''
                        })
                      : interfaceCopy('已复制 {{v0}}（已保存内容）', { v0: transfer.entry.name })
                    : transferLoading === 'cut'
                      ? interfaceCopy('正在准备剪切…')
                      : interfaceCopy('正在准备复制…')}
                </span>
                <Button
                  type="text"
                  size="small"
                  disabled={busy && !transferLoading}
                  onClick={cancelTransfer}
                >
                  {(transfer?.action ?? transferLoading) === 'cut'
                    ? interfaceCopy('取消剪切')
                    : interfaceCopy('取消复制')}
                </Button>
              </StatusNotice>
            )}
            {copiedPath && (
              <StatusNotice as="div" tone="success" role="status">
                <span>
                  {interfaceCopy('相对路径已复制')} · {copiedPath}
                </span>
                <Button type="text" size="small" onClick={() => setCopiedPath('')}>
                  {interfaceCopy('完成')}
                </Button>
              </StatusNotice>
            )}
            {error && !dialog && (
              <StatusNotice as="p" tone="error" role="alert">
                {error}
              </StatusNotice>
            )}
          </>
        }
        load={load}
        revision={revision + gitRevision}
        onRefresh={() => setRevision((value) => value + 1)}
        selectedKey={selectedPath}
        onFolder={(entry) => setDirectory(entry.key)}
        onRoot={() => setDirectory('')}
        onOpen={(entry, preview) => {
          const reference = referenceFor(entry);
          if (reference) {
            open?.openProjectReference?.(projectId, reference.id, reference.title);
            return;
          }
          open?.openProjectFile(projectId, entry.key, { preview });
        }}
        onRename={
          !readOnly && open?.fileMoved
            ? (entry) => {
                void prepareRename(entry);
              }
            : undefined
        }
        onMove={!readOnly && open?.fileMoved ? drop : undefined}
        isCut={(entry) =>
          Boolean(
            transfer?.action === 'cut' &&
            transfer.projectId === projectId &&
            (entry.key === transfer.entry.key ||
              (transfer.entry.folder && entry.key.startsWith(`${transfer.entry.key}/`)))
          )
        }
        onCancelClipboard={(transfer && !busy) || transferLoading ? cancelTransfer : undefined}
        clipboardActions={readOnly ? [] : ['copy', 'cut', 'paste']}
        onClipboard={(action, entry, parent) => {
          if (readOnly) return;
          if ((action === 'cut' || action === 'copy') && entry) void prepareTransfer(entry, action);
          if (action === 'paste') void paste(entry?.folder ? entry.key : (parent?.key ?? ''));
        }}
        onDelete={
          !readOnly && open?.beforeFileChange
            ? (entry) => {
                void prepareDelete(entry);
              }
            : undefined
        }
        emptyState={
          <ContentState
            layout="fill"
            title={interfaceCopy(directory ? '此文件夹为空' : '还没有项目文件')}
          />
        }
        directoryMenu={[
          ...(!readOnly && open?.openGit
            ? [
                {
                  key: 'project-git',
                  label: interfaceCopy('源代码管理'),
                  icon: <GitBranch size={15} />,
                  onClick: () => open.openGit?.(projectId)
                }
              ]
            : []),
          ...(!readOnly && open?.openCapability && !directory && manifestProject === projectId
            ? [
                {
                  key: 'project-capability',
                  label: interfaceCopy('能力调试'),
                  icon: <Puzzle size={15} />,
                  onClick: () => open.openCapability?.(projectId)
                }
              ]
            : []),
          ...(!readOnly && open?.openEnvironment
            ? [
                {
                  key: 'project-environment',
                  label: interfaceCopy('项目依赖'),
                  icon: <Package size={15} />,
                  onClick: () => open.openEnvironment?.(projectId)
                }
              ]
            : []),
          {
            key: 'project-quick-open',
            label: interfaceCopy('快速打开文件（Ctrl / ⌘ P）'),
            icon: <Search size={15} />,
            onClick: () => setQuickOpen(true)
          },
          ...(directoryMenu ?? [])
        ]}
        renderCreateMenu={
          !readOnly
            ? () => (
                <FileSystemCreateMenu
                  primary
                  disabled={busy}
                  items={[
                    {
                      key: 'create-folder',
                      label: interfaceCopy('新建文件夹'),
                      icon: <FolderPlus size={15} />,
                      onClick: () => create(directory, true)
                    },
                    {
                      key: 'create-file',
                      label: interfaceCopy('新建文件'),
                      icon: <FilePlus size={15} />,
                      onClick: () => create(directory)
                    }
                  ]}
                />
              )
            : undefined
        }
        menu={(entry, parent) =>
          readOnly
            ? []
            : entry && referenceFor(entry)
              ? [
                  {
                    key: 'open-reference',
                    label: interfaceCopy('查看固定版本'),
                    onClick: () => {
                      const reference = referenceFor(entry)!;
                      open?.openProjectReference?.(projectId, reference.id, reference.title);
                    }
                  },
                  {
                    key: 'manage-reference',
                    label: interfaceCopy('管理项目参考'),
                    onClick: () => open?.openProjectFiles?.(projectId)
                  }
                ]
              : [
                  ...(entry && !entry.folder
                    ? [
                        {
                          key: 'open',
                          label: interfaceCopy('打开并保留'),
                          icon: <SquareArrowOutUpRight size={15} />,
                          onClick: () =>
                            open?.openProjectFile(projectId, entry.key, { preview: false })
                        },
                        { type: 'divider' as const }
                      ]
                    : []),
                  {
                    key: 'new-file',
                    label: interfaceCopy('新建文件'),
                    icon: <FilePlus size={15} />,
                    disabled: busy,
                    onClick: () => create(entry?.folder ? entry.key : (parent?.key ?? ''))
                  },
                  {
                    key: 'new-folder',
                    label: interfaceCopy('新建文件夹'),
                    icon: <FolderPlus size={15} />,
                    disabled: busy,
                    onClick: () => create(entry?.folder ? entry.key : (parent?.key ?? ''), true)
                  },
                  ...(entry
                    ? [
                        {
                          key: 'copy',
                          label: interfaceCopy('复制'),
                          'aria-label': interfaceCopy('复制'),
                          icon: <Copy size={15} />,
                          extra: 'Ctrl / ⌘ C',
                          disabled: busy,
                          onClick: () => void prepareTransfer(entry, 'copy')
                        }
                      ]
                    : []),
                  ...[
                    ...(entry && open?.fileMoved && open.beforeFileChange
                      ? [
                          {
                            key: 'cut',
                            label: interfaceCopy('剪切'),
                            icon: <Scissors size={15} />,
                            extra: 'Ctrl / ⌘ X',
                            disabled: busy,
                            onClick: () => void prepareTransfer(entry)
                          }
                        ]
                      : []),
                    ...(transfer || transferLoading
                      ? [
                          {
                            key: 'paste',
                            label: interfaceCopy('粘贴'),
                            icon: <ClipboardPaste size={15} />,
                            extra: 'Ctrl / ⌘ V',
                            disabled:
                              busy || !canPaste(entry?.folder ? entry.key : (parent?.key ?? '')),
                            onClick: () =>
                              void paste(entry?.folder ? entry.key : (parent?.key ?? ''))
                          }
                        ]
                      : [])
                  ],
                  ...(entry
                    ? [
                        { type: 'divider' as const },
                        {
                          key: 'copy-path',
                          label: interfaceCopy('复制相对路径'),
                          icon: <Copy size={15} />,
                          onClick: () => {
                            void copyTextToClipboard(entry.key).then((copied) => {
                              if (!mounted.current) return;
                              setCopiedPath(copied ? entry.key : '');
                              setError(copied ? '' : interfaceCopy('无法复制路径，请重试'));
                            });
                          }
                        },
                        ...(open?.fileMoved
                          ? [
                              {
                                key: 'rename',
                                label: interfaceCopy('重命名'),
                                'aria-label': interfaceCopy('重命名'),
                                icon: <Pencil size={15} />,
                                extra: 'F2',
                                disabled: busy,
                                onClick: () => {
                                  void prepareRename(entry);
                                }
                              }
                            ]
                          : []),
                        ...(open?.beforeFileChange
                          ? [
                              {
                                key: 'delete',
                                label: entry.folder
                                  ? interfaceCopy('删除文件夹')
                                  : interfaceCopy('删除文件'),
                                'aria-label': entry.folder
                                  ? interfaceCopy('删除文件夹')
                                  : interfaceCopy('删除文件'),
                                icon: <Trash2 size={15} />,
                                extra: 'Delete',
                                danger: true,
                                disabled: busy,
                                onClick: () => {
                                  void prepareDelete(entry);
                                }
                              }
                            ]
                          : [])
                      ]
                    : [])
                ]
        }
      />
      <Modal
        open={Boolean(dialog)}
        overlaySize={dialog?.action === 'delete' ? 'compact' : 'prompt'}
        cancelButtonProps={{ variant: 'outlined' }}
        title={
          dialog?.action === 'delete'
            ? dialog.folder
              ? interfaceCopy('删除文件夹')
              : interfaceCopy('删除文件')
            : dialog?.action === 'copy'
              ? interfaceCopy('复制副本')
              : dialog?.action === 'rename'
                ? interfaceCopy('重命名')
                : dialog?.action === 'folder'
                  ? interfaceCopy('新建文件夹')
                  : interfaceCopy('新建文件')
        }
        okText={
          dialog?.action === 'delete'
            ? interfaceCopy('删除')
            : dialog?.action === 'copy'
              ? interfaceCopy('复制')
              : dialog?.action === 'rename'
                ? interfaceCopy('重命名')
                : interfaceCopy('创建')
        }
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        okButtonProps={{
          'aria-label':
            dialog?.action === 'delete'
              ? interfaceCopy('删除')
              : dialog?.action === 'copy'
                ? interfaceCopy('复制')
                : dialog?.action === 'rename'
                  ? interfaceCopy('重命名')
                  : interfaceCopy('创建'),
          danger: dialog?.action === 'delete',
          disabled:
            busy ||
            (dialog?.action !== 'delete' && !validName) ||
            (dialog?.action === 'copy' && newPath === dialog.path)
        }}
        onCancel={() => {
          if (!busy) setDialog(undefined);
        }}
        onOk={() => void submit()}
      >
        {dialog?.action === 'delete' ? (
          <p>
            {interfaceCopy('删除 ')}
            {dialog.path}
            {dialog.folder ? interfaceCopy(' 及其中所有文件和子文件夹') : ''}？
          </p>
        ) : (
          <>
            {dialog?.action === 'rename' || dialog?.action === 'copy' ? (
              <div className="project-rename-field">
                <span>{interfaceCopy('当前名称')}</span>
                <span>{dialog.path}</span>
              </div>
            ) : (
              <p>
                {interfaceCopy('保存位置：')}
                {dialog?.parent || interfaceCopy('项目根目录')}
              </p>
            )}
            {dialog?.action === 'copy' && (
              <p>{interfaceCopy('复制已保存的文件内容；原文件的未保存编辑仍留在原标签中。')}</p>
            )}
            <label
              className={
                dialog?.action === 'rename' || dialog?.action === 'copy'
                  ? 'project-rename-field'
                  : undefined
              }
            >
              {dialog?.action === 'rename' && <span>{interfaceCopy('新名称')}</span>}
              {dialog?.action === 'copy' && <span>{interfaceCopy('副本名称')}</span>}
              <Input
                autoFocus
                disabled={busy}
                aria-label={
                  dialog?.action === 'copy'
                    ? interfaceCopy('副本名称')
                    : dialog?.action === 'rename'
                      ? interfaceCopy('新名称')
                      : dialog?.action === 'folder'
                        ? interfaceCopy('文件夹名称')
                        : interfaceCopy('新文件名称')
                }
                placeholder={interfaceCopy('例如 index.ts 或 src/index.ts')}
                value={name}
                onChange={(event) => setName(event.target.value)}
                onPressEnter={() => {
                  void submit();
                }}
              />
            </label>
          </>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </div>
  );
}
