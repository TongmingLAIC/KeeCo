import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton, IconButton } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import type {
  ProjectCatalogView,
  ProjectGitBranchesReview,
  ProjectView,
  ProjectWorkspaceResolution
} from '@keeco/contracts';
import {
  defaultProjectAppearance,
  projectWorkspaceFolderSlug,
  type ProjectAppearance
} from '@keeco/contracts';
import { formatByteSize } from '../../shared/domain/artifactPayload';
import { ProjectAppearancePicker, ProjectMark } from './ProjectAppearance';
import { ApiError, createClientIdempotencyKey } from '@keeco/shared/api';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Modal, PickerPopover } from '@keeco/components/basic';
import {
  Check,
  ChevronDown,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Monitor,
  Plus,
  X
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  announceProjectsChanged,
  chooseProjectFolder,
  createFolderProject,
  createProject,
  createWorkspaceProject,
  resolveDefaultWorkspace,
  getProject,
  getProjectBranches,
  listProjects,
  type LocalFolderSelection
} from '@keeco/plugins/projects/client/projectApi';
import { ProjectGitBranchDialog } from '@keeco/plugins/projects/client/workspace/ProjectGitBranchDialog';
import { useSharedSessionLayout } from './SessionLayout';
import './projects.css';

export const projectMessage = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');

/** Why the ladder picked this root (feat/project-default-workspace). */
export function workspaceReason(workspace: ProjectWorkspaceResolution): string {
  const free =
    workspace.freeBytes === undefined
      ? ''
      : interfaceCopy('空闲 {{v0}}', { v0: formatByteSize(workspace.freeBytes) });
  const drive = /^([A-Za-z]:)/u.exec(workspace.root)?.[1] ?? '';
  switch (workspace.source) {
    case 'configured-root':
      return `${interfaceCopy('已配置的工作区根目录')} · ${workspace.root}`;
    case 'd-drive':
      return free ? interfaceCopy('D 盘（{{v0}}）', { v0: free }) : interfaceCopy('D 盘');
    case 'largest-drive':
      return free
        ? interfaceCopy('空闲最大的盘 {{v0}}（{{v1}}）', { v0: drive, v1: free })
        : interfaceCopy('空闲最大的盘 {{v0}}', { v0: drive });
    default:
      return interfaceCopy('未找到满足条件的外部盘，使用 KeeCo 数据目录') + ` · ${workspace.root}`;
  }
}

export function useProjectsCatalog() {
  useInterfaceLanguage();
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [available, setAvailable] = useState(false);
  const [unavailableReason, setUnavailableReason] =
    useState<ProjectCatalogView['unavailableReason']>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localFoldersAvailable, setLocalFoldersAvailable] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = () => setRevision((value) => value + 1);
    window.addEventListener('keeco-projects-changed', changed);
    return () => window.removeEventListener('keeco-projects-changed', changed);
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void listProjects()
      .then((result) => {
        if (active) {
          setProjects(result.projects);
          setAvailable(result.available);
          setLocalFoldersAvailable(result.localFoldersAvailable === true);
          setUnavailableReason(result.unavailableReason);
        }
      })
      .catch((error) => {
        if (!active) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          setProjects([]);
          setAvailable(false);
          setLocalFoldersAvailable(false);
        }
        setError(projectMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  return {
    projects,
    available,
    localFoldersAvailable,
    unavailableReason,
    loading,
    error,
    revision,
    retry: () => setRevision((value) => value + 1)
  };
}

/** Shared by sidebar and composer; the callback runs only with the server's project ID. */
export function CreateProjectDialog({
  open,
  onClose,
  onCreated,
  onAfterClose,
  useImmediately = false,
  initialName = ''
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (project: ProjectView) => void;
  onAfterClose?: () => void;
  useImmediately?: boolean;
  initialName?: string;
}) {
  useInterfaceLanguage();
  const [name, setName] = useState('');
  const [appearance, setAppearance] = useState<ProjectAppearance>(defaultProjectAppearance);
  const [operation, setOperation] = useState<'choose' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [folderError, setFolderError] = useState('');
  const [folder, setFolder] = useState<LocalFolderSelection>();
  const [folderCapability, setFolderCapability] = useState<
    'loading' | 'available' | 'unavailable' | 'error'
  >('loading');
  const [capabilityRevision, setCapabilityRevision] = useState(0);
  // A successful create navigates to the project conversation where the composer
  // takes focus; the dialog's leave-motion focus restore and the caller's
  // afterClose refocus would fire later and steal it back. Cancel/Esc closes
  // keep the default restore.
  const [suppressFocusRestore, setSuppressFocusRestore] = useState(false);
  // Default workspace (feat/project-default-workspace): a prefilled folder name
  // under the host-resolved root. Clearing the name falls back to a plain group.
  const [workspace, setWorkspace] = useState<ProjectWorkspaceResolution | null>(null);
  const [workspaceFolder, setWorkspaceFolder] = useState('');
  const [workspaceTouched, setWorkspaceTouched] = useState(false);
  const commandKey = useRef('');
  const working = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const folderAction = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const nameFieldId = useId();
  const folderLabelId = useId();
  const workspaceFieldId = useId();
  const workspaceLabelId = useId();
  const initialNameRef = useRef(initialName);
  const autoName = useRef('');
  const generation = useRef(0);
  const busy = operation !== null;
  const choosing = operation === 'choose';
  const folderActionLabel = choosing
    ? interfaceCopy('正在选择…')
    : folder
      ? interfaceCopy('更换文件夹')
      : interfaceCopy('添加文件夹');
  useEffect(() => {
    initialNameRef.current = initialName;
  }, [initialName]);
  useEffect(() => {
    if (!open) return;
    setName(initialNameRef.current.slice(0, 120));
    setAppearance(defaultProjectAppearance);
    setError('');
    setFolderError('');
    setFolder(undefined);
    setOperation(null);
    working.current = false;
    setSuppressFocusRestore(false);
    autoName.current = '';
    setWorkspace(null);
    setWorkspaceTouched(false);
    setWorkspaceFolder(projectWorkspaceFolderSlug(initialNameRef.current));
    commandKey.current = createClientIdempotencyKey('create-project');
    return () => {
      generation.current += 1;
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    setFolderCapability('loading');
    let active = true;
    void listProjects()
      .then((catalog) => {
        if (active)
          setFolderCapability(catalog.localFoldersAvailable === true ? 'available' : 'unavailable');
      })
      .catch(() => {
        if (active) setFolderCapability('error');
      });
    return () => {
      active = false;
    };
  }, [open, capabilityRevision]);
  // One ladder preview per dialog open; the slug itself is derived locally so
  // typing never rounds-trips the server.
  useEffect(() => {
    if (!open || folderCapability !== 'available') return;
    let active = true;
    void resolveDefaultWorkspace(initialNameRef.current)
      .then((resolution) => {
        if (active) setWorkspace(resolution);
      })
      .catch(() => {
        if (active) setWorkspace(null);
      });
    return () => {
      active = false;
    };
  }, [open, folderCapability]);
  // Full preview path: the ladder root plus the (editable) folder name.
  const workspaceFullPath = workspace
    ? workspaceFolder.trim()
      ? `${workspace.root.replace(/[\\/]+$/, '')}/${workspaceFolder.trim()}`
      : workspace.root
    : '';
  function edited() {
    setError('');
    commandKey.current = createClientIdempotencyKey('create-project');
  }
  async function chooseFolder() {
    if (working.current) return;
    const requestGeneration = generation.current;
    working.current = true;
    setOperation('choose');
    setFolderError('');
    try {
      const { selection } = await chooseProjectFolder();
      if (requestGeneration !== generation.current) return;
      if (selection) {
        if (!name.trim() || name === autoName.current) {
          autoName.current = selection.name.slice(0, 120);
          setName(autoName.current);
        }
        setFolder(selection);
        edited();
      }
    } catch (cause) {
      if (requestGeneration === generation.current) setFolderError(projectMessage(cause));
    } finally {
      if (requestGeneration === generation.current) {
        working.current = false;
        setOperation(null);
      }
    }
  }
  async function save() {
    if (working.current || !name.trim()) return;
    const requestGeneration = generation.current;
    working.current = true;
    setOperation('save');
    setError('');
    try {
      const body = {
        name: name.trim(),
        description: '',
        appearance,
        commandKey: commandKey.current
      };
      // Precedence: a chooser-selected folder wins; then the default workspace
      // (if the folder name survived); then a plain grouping-only project.
      const { project } = folder
        ? await createFolderProject({ ...body, selectionToken: folder.token })
        : workspace && workspaceFolder.trim()
          ? await createWorkspaceProject({ ...body, folderName: workspaceFolder.trim() })
          : await createProject(body);
      setSuppressFocusRestore(true);
      announceProjectsChanged();
      if (requestGeneration === generation.current) onCreated(project);
    } catch (cause) {
      if (requestGeneration === generation.current) setError(projectMessage(cause));
    } finally {
      if (requestGeneration === generation.current) {
        working.current = false;
        setOperation(null);
      }
    }
  }
  return (
    <Modal
      className="sess-project-create"
      title={interfaceCopy('创建项目')}
      overlaySize="compact"
      open={open}
      afterClose={suppressFocusRestore ? undefined : onAfterClose}
      onCancel={() => {
        if (!working.current) onClose();
      }}
      afterOpenChange={(visible) => {
        if (visible) nameInput.current?.focus();
      }}
      focusable={{ focusTriggerAfterClose: !suppressFocusRestore }}
      mask={{ closable: false }}
      closable={!busy}
      keyboard={!busy}
      onOk={() => void save()}
      okText={useImmediately ? interfaceCopy('创建并使用') : interfaceCopy('创建项目')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={operation === 'save'}
      cancelButtonProps={{ disabled: busy }}
      okButtonProps={{
        'aria-label': useImmediately ? interfaceCopy('创建并使用') : interfaceCopy('创建项目'),
        disabled: busy || !name.trim()
      }}
    >
      <div className="sess-project-form">
        <div className="sess-project-name-field">
          <TextInput
            id={nameFieldId}
            ref={nameInput}
            autoFocus
            aria-label={interfaceCopy('项目名称')}
            prefix={
              <ProjectAppearancePicker
                value={appearance}
                disabled={busy}
                onChange={(value) => {
                  setAppearance(value);
                  edited();
                }}
              />
            }
            placeholder={interfaceCopy('项目名称')}
            maxLength={120}
            value={name}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value);
              autoName.current = '';
              if (!workspaceTouched)
                setWorkspaceFolder(projectWorkspaceFolderSlug(event.target.value));
              edited();
            }}
            onPressEnter={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              void save();
            }}
          />
        </div>
        {folderCapability === 'available' && !folder ? (
          <div className="sess-project-folder-selection">
            <span className="sess-project-field-label" id={workspaceLabelId}>
              {interfaceCopy('默认工作区')}
            </span>
            <div
              className="sess-project-folder-panel"
              role="group"
              aria-labelledby={workspaceLabelId}
            >
              <div className="sess-project-folder-panel-row">
                <div className="sess-project-folder-panel-copy">
                  {workspace ? (
                    <>
                      <p className="sess-project-folder-path" title={workspaceFullPath}>
                        {workspaceFullPath}
                      </p>
                      <p className="sess-muted">{workspaceReason(workspace)}</p>
                    </>
                  ) : (
                    <p className="sess-muted">{interfaceCopy('正在读取工作区根目录…')}</p>
                  )}
                  <p className="sess-muted">
                    {interfaceCopy('认可默认值时只需保留文件夹名称；清空则创建不带工作区的项目。')}
                  </p>
                </div>
                <ControlButton
                  htmlType="button"
                  variant="outlined"
                  disabled={busy}
                  loading={choosing}
                  onClick={() => void chooseFolder()}
                >
                  {interfaceCopy('更改位置')}
                </ControlButton>
              </div>
              <TextInput
                id={workspaceFieldId}
                aria-label={interfaceCopy('工作区文件夹名')}
                placeholder={interfaceCopy('文件夹名称')}
                maxLength={100}
                value={workspaceFolder}
                disabled={busy}
                onChange={(event) => {
                  setWorkspaceFolder(event.target.value);
                  setWorkspaceTouched(true);
                  edited();
                }}
              />
            </div>
          </div>
        ) : null}
        {folderCapability !== 'unavailable' ? (
          <div className="sess-project-folder-selection">
            <span className="sess-project-field-label" id={folderLabelId}>
              {interfaceCopy('源文件夹')}
            </span>
            <div className="sess-project-folder-panel" role="group" aria-labelledby={folderLabelId}>
              {folderCapability === 'loading' ? (
                <ContentState
                  busy
                  title={interfaceCopy('正在读取文件夹选项…')}
                  className="sess-muted"
                />
              ) : folderCapability === 'error' ? (
                <StatusNotice
                  as="div"
                  tone="error"
                  role="alert"
                  className="sess-project-folder-panel-status"
                >
                  <p>{interfaceCopy('文件夹选项读取失败')}</p>
                  <ControlButton
                    variant="outlined"
                    disabled={busy}
                    onClick={() => setCapabilityRevision((value) => value + 1)}
                  >
                    {interfaceCopy('重试')}
                  </ControlButton>
                </StatusNotice>
              ) : (
                <>
                  <div className="sess-project-folder-panel-row">
                    <div className="sess-project-folder-panel-copy">
                      {folder && (
                        <div className="sess-project-folder-selection-value">
                          <p className="sess-project-folder-path" title={folder.path}>
                            {folder.path}
                          </p>
                          <IconButton
                            label={interfaceCopy('清除文件夹选择')}
                            icon={<X size={16} aria-hidden="true" />}
                            disabled={busy}
                            onClick={() => {
                              setFolder(undefined);
                              setFolderError('');
                              edited();
                              folderAction.current?.focus();
                            }}
                          />
                        </div>
                      )}
                      <p className="sess-muted">
                        {folder
                          ? interfaceCopy('项目文件操作会读写此文件夹。')
                          : interfaceCopy('可选。项目文件操作会读写所选文件夹。')}
                      </p>
                    </div>
                    <ControlButton
                      ref={folderAction}
                      htmlType="button"
                      variant="outlined"
                      icon={folder ? undefined : <FolderPlus size={16} aria-hidden="true" />}
                      disabled={busy}
                      loading={choosing}
                      onClick={() => void chooseFolder()}
                    >
                      {folderActionLabel}
                    </ControlButton>
                  </div>
                  {folderError ? (
                    <StatusNotice as="p" tone="error" role="alert">
                      {folderError}
                    </StatusNotice>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : null}
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
      </div>
    </Modal>
  );
}

export function ProjectPicker({
  projectId,
  disabled,
  onSelect,
  label = interfaceCopy('选择项目'),
  triggerLabel,
  allowCreate = true
}: {
  projectId: string | null;
  disabled?: boolean;
  onSelect: (project: ProjectView | null) => void;
  label?: string;
  triggerLabel?: string;
  allowCreate?: boolean;
}) {
  useInterfaceLanguage();
  const catalog = useProjectsCatalog();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [folderOpenError, setFolderOpenError] = useState('');
  const folderSelectionGeneration = useRef(0);
  useEffect(() => {
    return () => {
      folderSelectionGeneration.current += 1;
    };
  }, [projectId, disabled]);
  const [current, setCurrent] = useState<ProjectView>();
  const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  useEffect(() => {
    let active = true;
    setCurrent(undefined);
    if (projectId)
      void getProject(projectId)
        .then((result) => {
          if (active) setCurrent(result.project);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId, catalog.revision]);
  const selected = catalog.projects.find((project) => project.id === projectId) ?? current;
  const candidates = catalog.projects.filter(
    (project) =>
      project.lifecycle === 'active' &&
      project.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  );
  function choose(project: ProjectView | null) {
    folderSelectionGeneration.current += 1;
    setOpen(false);
    setSearch('');
    onSelect(project);
  }
  async function openFolderProject() {
    if (openingFolder) return;
    const requestGeneration = folderSelectionGeneration.current;
    setOpeningFolder(true);
    setFolderOpenError('');
    try {
      const { selection } = await chooseProjectFolder();
      // A null selection is the user cancelling the native picker, not a failure.
      if (!selection || requestGeneration !== folderSelectionGeneration.current) return;
      const { project } = await createFolderProject({
        name: selection.name.slice(0, 120),
        description: '',
        commandKey: createClientIdempotencyKey('open-folder-project'),
        selectionToken: selection.token
      });
      announceProjectsChanged();
      if (requestGeneration === folderSelectionGeneration.current) choose(project);
    } catch (cause) {
      // An unavailable host, an expired authorization or a failed create all
      // leave the button unchanged; surface why so the user can recover.
      if (requestGeneration === folderSelectionGeneration.current)
        setFolderOpenError(projectMessage(cause));
    } finally {
      setOpeningFolder(false);
    }
  }
  return (
    <>
      <PickerPopover
        overlaySize="compact"
        open={open && !disabled}
        onOpenChange={setOpen}
        trigger="click"
        placement="topLeft"
        content={
          <div
            className="sess-project-picker"
            onKeyDown={(event) => {
              if (event.key === 'Escape') setOpen(false);
            }}
          >
            <label className="sess-project-search">
              <UnifiedSearchInput
                variant="borderless"
                autoFocus
                aria-label={interfaceCopy('搜索项目')}
                placeholder={interfaceCopy('搜索项目')}
                value={search}
                onChange={(value) => setSearch(value)}
              />
            </label>
            <div
              className="sess-project-picker-list"
              role="group"
              aria-label={interfaceCopy('可用项目')}
            >
              {catalog.loading ? (
                <StatusNotice as="p" tone="info" role="status" className="sess-muted">
                  {interfaceCopy('读取项目…')}
                </StatusNotice>
              ) : null}
              {catalog.error ? (
                <StatusNotice as="p" tone="error" role="alert">
                  {catalog.error}
                  <ControlButton type="text" className="sess-text-button" onClick={catalog.retry}>
                    {interfaceCopy('重试')}
                  </ControlButton>
                </StatusNotice>
              ) : null}
              {candidates.map((project) => (
                <ControlButton
                  type="text"
                  key={project.id}
                  htmlType="button"
                  className="sess-project-option"
                  aria-pressed={project.id === projectId}
                  onClick={() => choose(project)}
                >
                  <ProjectMark appearance={project.appearance} />
                  <span>{project.name}</span>
                  {project.id === projectId ? <Check size={16} /> : null}
                </ControlButton>
              ))}
              {!catalog.loading && !catalog.error && !catalog.available ? (
                <StatusNotice as="p" tone="warning" role="status" className="sess-muted">
                  {interfaceCopy('项目暂不可用，请稍后重试。')}
                </StatusNotice>
              ) : !catalog.loading && !catalog.error && !candidates.length ? (
                <p className="sess-muted">{interfaceCopy('没有找到项目')}</p>
              ) : null}
            </div>
            <div className="sess-project-picker-footer">
              {selected ? (
                <ProjectFileEntry project={selected} onOpen={() => setOpen(false)} />
              ) : null}
              {allowCreate && catalog.available && catalog.localFoldersAvailable ? (
                <ControlButton
                  type="text"
                  htmlType="button"
                  className="sess-project-option"
                  disabled={openingFolder}
                  onClick={() => void openFolderProject()}
                >
                  <FolderOpen size={16} />
                  {openingFolder ? interfaceCopy('正在打开…') : interfaceCopy('打开本地文件夹')}
                </ControlButton>
              ) : null}
              {folderOpenError ? (
                <StatusNotice as="p" tone="error" role="alert">
                  {folderOpenError}
                </StatusNotice>
              ) : null}
              {allowCreate && catalog.available ? (
                <ControlButton
                  type="text"
                  htmlType="button"
                  className="sess-project-option"
                  onClick={() => {
                    setOpen(false);
                    setCreating(true);
                  }}
                >
                  <Plus size={16} />
                  {interfaceCopy('新建项目')}
                </ControlButton>
              ) : null}
              {projectId ? (
                <ControlButton
                  type="text"
                  htmlType="button"
                  className="sess-project-option"
                  onClick={() => choose(null)}
                >
                  <X size={16} />
                  <span>{interfaceCopy('清除项目选择')}</span>
                </ControlButton>
              ) : null}
            </div>
          </div>
        }
      >
        <ControlButton
          type="text"
          htmlType="button"
          className="sess-project-trigger"
          ref={triggerRef}
          aria-label={label}
          aria-expanded={open}
          disabled={disabled}
        >
          <ProjectMark appearance={selected?.appearance} />
          <span>
            {triggerLabel ??
              (projectId
                ? (selected?.name ?? interfaceCopy('项目不可用'))
                : interfaceCopy('选择项目'))}
          </span>
          <ChevronDown size={13} />
        </ControlButton>
      </PickerPopover>
      {selected ? (
        selected.localFolder ? (
          <LocalProjectContext
            key={`${selected.id}:${selected.localFolder.path}`}
            project={selected}
          />
        ) : (
          <span
            className="sess-project-local-context"
            title={catalog.localFoldersAvailable ? undefined : window.location.host}
          >
            <Monitor size={14} />
            {catalog.loading
              ? interfaceCopy('读取环境…')
              : catalog.error
                ? interfaceCopy('环境未知')
                : catalog.localFoldersAvailable
                  ? interfaceCopy('当前设备')
                  : interfaceCopy('远程环境')}
          </span>
        )
      ) : null}
      <CreateProjectDialog
        open={creating}
        useImmediately
        initialName={search}
        onClose={() => setCreating(false)}
        onAfterClose={() => triggerRef.current?.focus()}
        onCreated={(project) => {
          setCreating(false);
          choose(project);
        }}
      />
    </>
  );
}

function ProjectFileEntry({ project, onOpen }: { project: ProjectView; onOpen: () => void }) {
  useInterfaceLanguage();
  const layout = useSharedSessionLayout();
  return layout?.openProjectFiles ? (
    <ControlButton
      type="text"
      className="sess-project-option"
      onClick={() => {
        onOpen();
        layout.openProjectFiles?.(project.id, project.name);
      }}
    >
      <FolderOpen size={15} />
      {interfaceCopy('浏览项目文件')}
    </ControlButton>
  ) : null;
}

function LocalProjectContext({ project }: { project: ProjectView }) {
  useInterfaceLanguage();
  const [branches, setBranches] = useState<ProjectGitBranchesReview>();
  const [branchOpen, setBranchOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === project.id) setRevision((value) => value + 1);
    };
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener('keeco-project-files-changed', changed);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('keeco-project-files-changed', changed);
      window.removeEventListener('focus', refresh);
    };
  }, [project.id]);
  useEffect(() => {
    let active = true;
    void getProjectBranches(project.id)
      .then((review) => {
        if (active) setBranches(review);
      })
      .catch(() => {
        if (active) setBranches(undefined);
      });
    return () => {
      active = false;
    };
  }, [project.id, project.localFolder?.path, revision]);
  return (
    <div className="sess-project-local-context">
      <span>
        <Monitor size={14} />
        {interfaceCopy('当前设备')}
      </span>
      {branches?.branches.length ? (
        <ControlButton
          htmlType="button"
          className="sess-text-button"
          aria-label={interfaceCopy('当前分支：{{v0}}，切换分支', {
            v0: branches.current ?? interfaceCopy('游离 HEAD')
          })}
          aria-haspopup="dialog"
          aria-expanded={branchOpen}
          onClick={() => setBranchOpen(true)}
          title={branches.current ?? interfaceCopy('游离 HEAD')}
        >
          <GitBranch size={14} />
          <span className="sess-project-git-summary">
            {branches.current ?? interfaceCopy('游离 HEAD')}
          </span>
          <ChevronDown size={13} />
        </ControlButton>
      ) : null}
      <ProjectGitBranchDialog
        projectId={project.id}
        open={branchOpen}
        allowCreate={false}
        onClose={() => setBranchOpen(false)}
        onComplete={(result) => {
          setBranches(
            (review) => review && { ...review, current: result.branch, head: result.head }
          );
          setBranchOpen(false);
        }}
      />
    </div>
  );
}
