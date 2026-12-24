import { ContentState } from '@keeco/components/basic/ContentState';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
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
import { FolderAccessBadge } from './FolderAccessBadge';
import { ProjectFolderSummary } from './ProjectFolderSummary';
import {
  ProjectAuxiliaryFolders,
  ProjectFolderLocation,
  projectFoldersOverlap,
  type DraftAuxiliaryFolder
} from './ProjectAuxiliaryFolders';
import { ApiError, createClientIdempotencyKey } from '@keeco/shared/api';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Modal } from '@keeco/components/basic';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { Check, ChevronDown, FolderOpen, GitBranch, Monitor, Plus, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  announceProjectsChanged,
  chooseProjectFolder,
  createFolderProject,
  createProject,
  createWorkspaceProject,
  getProject,
  getProjectBranches,
  listProjects,
  resolveDefaultWorkspace,
  type LocalFolderSelection
} from '@keeco/plugins/projects/client/projectApi';
import { ProjectGitBranchDialog } from '@keeco/plugins/projects/client/workspace/ProjectGitBranchDialog';
import { useSharedSessionLayout } from './SessionLayoutContext';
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
  // The ladder only prefers a volume with enough free space; name the bar it
  // applied so "满足条件" and "空闲最大" are not left unstated.
  const threshold = formatByteSize(workspace.thresholdBytes);
  switch (workspace.source) {
    case 'configured-root':
      return `${interfaceCopy('已配置的工作区根目录')} · ${workspace.root}`;
    case 'd-drive':
      return free ? interfaceCopy('优先 D 盘（{{v0}}）', { v0: free }) : interfaceCopy('优先 D 盘');
    case 'largest-drive':
      return free
        ? interfaceCopy('空闲最大的盘 {{v0}}（{{v1}}，至少 {{v2}}）', {
            v0: drive,
            v1: free,
            v2: threshold
          })
        : interfaceCopy('空闲最大的盘 {{v0}}（至少 {{v1}}）', { v0: drive, v1: threshold });
    default:
      return (
        interfaceCopy('未找到满足 {{v0}} 空闲空间的外部盘，使用 KeeCo 数据目录', {
          v0: threshold
        }) + ` · ${workspace.root}`
      );
  }
}

export function useProjectsCatalog(enabled = true) {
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
    if (!enabled) return;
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
        if (error instanceof ApiError && !canRetainQueryData(error)) {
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
  }, [enabled, revision]);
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
  const [operation, setOperation] = useState<'choose' | 'auxiliary' | 'save' | null>(null);
  const [suppressFocusRestore, setSuppressFocusRestore] = useState(false);
  const [error, setError] = useState('');
  const [folderError, setFolderError] = useState('');
  const [folder, setFolder] = useState<LocalFolderSelection>();
  const [auxiliaryFolders, setAuxiliaryFolders] = useState<DraftAuxiliaryFolder[]>([]);
  const overlap =
    folder && auxiliaryFolders.some(({ path }) => projectFoldersOverlap(folder.path, path));
  const [folderCapability, setFolderCapability] = useState<
    'loading' | 'available' | 'unavailable' | 'error'
  >('loading');
  const [capabilityRevision, setCapabilityRevision] = useState(0);
  // Default workspace (feat/project-default-workspace): a prefilled folder name
  // under the host-resolved root. Clearing the name falls back to a plain group.
  const [workspace, setWorkspace] = useState<ProjectWorkspaceResolution | null>(null);
  const [workspaceFolder, setWorkspaceFolder] = useState('');
  const [workspaceTouched, setWorkspaceTouched] = useState(false);
  const commandKey = useRef('');
  const working = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const folderAction = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const previousOperation = useRef(operation);
  const nameFieldId = useId();
  const folderLabelId = useId();
  const folderHintId = useId();
  const folderPathId = useId();
  const workspaceFieldId = useId();
  const workspaceLabelId = useId();
  const initialNameRef = useRef(initialName);
  const autoName = useRef('');
  const generation = useRef(0);
  const busy = operation !== null;
  const choosing = operation === 'choose';
  const defaultMark =
    appearance.kind === 'icon' &&
    appearance.value === defaultProjectAppearance.value &&
    appearance.color === defaultProjectAppearance.color &&
    !appearance.filled;
  const folderActionLabel = choosing
    ? interfaceCopy('正在选择…')
    : folder
      ? interfaceCopy('更换文件夹')
      : interfaceCopy('添加文件夹');
  // Full preview path: the ladder root plus the (editable) folder name.
  const workspaceFullPath = workspace
    ? workspaceFolder.trim()
      ? `${workspace.root.replace(/[\\/]+$/, '')}/${workspaceFolder.trim()}`
      : workspace.root
    : '';
  useEffect(() => {
    initialNameRef.current = initialName;
  }, [initialName]);
  useEffect(() => {
    if (open && !operation) {
      if (previousOperation.current === 'choose') folderAction.current?.focus();
      if (previousOperation.current === 'save' && error) nameInput.current?.focus();
    }
    previousOperation.current = operation;
  }, [open, operation, error]);
  useEffect(() => {
    if (!open) return;
    setName(initialNameRef.current.slice(0, 120));
    setAppearance(defaultProjectAppearance);
    setError('');
    setFolderError('');
    setFolder(undefined);
    setAuxiliaryFolders([]);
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
  function edited() {
    setError('');
    commandKey.current = createClientIdempotencyKey('create-project');
  }
  function clearFolder() {
    setFolder(undefined);
    setAuxiliaryFolders([]);
    setFolderError('');
    edited();
    folderAction.current?.focus();
  }
  const clearButton = (onClick: () => void) => (
    <IconButton
      label={interfaceCopy('清除文件夹选择')}
      icon={<X size={16} aria-hidden />}
      disabled={busy}
      onClick={onClick}
    />
  );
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
    if (working.current || !name.trim() || overlap) return;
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
        ? await createFolderProject({
            ...body,
            selectionToken: folder.token,
            ...(auxiliaryFolders.length && {
              auxiliaryFolders: auxiliaryFolders.map(({ selectionToken, access }) => ({
                selectionToken,
                access
              }))
            })
          })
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
      rootClassName="sess-project-create-root"
      classNames={{
        container: 'sess-project-create-container',
        body: 'sess-project-create-body',
        title: 'sess-project-create-title',
        close: 'sess-project-create-close',
        mask: 'sess-project-create-mask',
        footer: 'sess-project-create-footer'
      }}
      closeIcon={<X size={20} aria-hidden />}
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
      mask={{ closable: !busy && !name && !folder && defaultMark }}
      closable={!busy}
      keyboard={!busy}
      onOk={() => void save()}
      okText={useImmediately ? interfaceCopy('创建并使用') : interfaceCopy('创建项目')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={operation === 'save'}
      cancelButtonProps={{
        disabled: busy,
        color: 'primary',
        variant: 'filled'
      }}
      okButtonProps={{
        className: 'sess-project-create-submit',
        'aria-label': useImmediately ? interfaceCopy('创建并使用') : interfaceCopy('创建项目'),
        disabled: busy || !name.trim() || overlap
      }}
    >
      <div className="sess-project-form">
        <div className="sess-project-name-field">
          <ProjectAppearancePicker
            value={appearance}
            triggerVariant="text"
            disabled={busy}
            onChange={(value) => {
              setAppearance(value);
              edited();
            }}
          />
          <TextInput
            id={nameFieldId}
            ref={nameInput}
            variant="filled"
            autoFocus
            aria-label={interfaceCopy('项目名称')}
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
          <div className="sess-project-create-folder">
            <div className="sess-project-field-label" id={folderLabelId}>
              {interfaceCopy('主文件夹')}{' '}
              {folderCapability === 'available' && <FolderAccessBadge access="write" />}
            </div>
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
                  <div className={folder ? 'sess-project-folder-selection-value' : undefined}>
                    {folder && (
                      <ProjectFolderLocation primary path={folder.path} pathId={folderPathId} />
                    )}
                    <ControlButton
                      ref={folderAction}
                      className={folder ? undefined : 'sess-project-folder-add'}
                      aria-label={folderActionLabel}
                      aria-describedby={folder ? `${folderPathId} ${folderHintId}` : folderHintId}
                      htmlType="button"
                      block={!folder}
                      icon={!folder && !choosing ? <Plus size={16} aria-hidden /> : undefined}
                      color={folder ? 'primary' : 'default'}
                      variant="text"
                      inline={Boolean(folder)}
                      hoverStyle={folder ? undefined : 'outlined'}
                      disabled={busy}
                      loading={choosing}
                      onClick={() => void chooseFolder()}
                    >
                      {folder && !choosing ? interfaceCopy('更换') : folderActionLabel}
                    </ControlButton>
                    {folder &&
                      (auxiliaryFolders.length ? (
                        <ConfirmActionButton
                          disabled={busy}
                          confirmTitle={interfaceCopy('清除文件夹选择？')}
                          confirmContent={interfaceCopy(
                            '将同时清除所有辅助文件夹的选择和权限设置。本地文件会保留。'
                          )}
                          renderTrigger={clearButton}
                          onConfirm={clearFolder}
                        />
                      ) : (
                        clearButton(clearFolder)
                      ))}
                  </div>
                  <p className="sess-project-folder-hint" id={folderHintId}>
                    {folder
                      ? interfaceCopy('创建后，项目可在此文件夹中读取、新建、修改和删除文件。')
                      : interfaceCopy('可选。选择主文件夹后，可继续添加辅助文件夹。')}
                  </p>
                  {folderError || overlap ? (
                    <StatusNotice as="p" tone="error" role="alert">
                      {folderError || interfaceCopy('文件夹不能重复或互相包含，请选择其他文件夹。')}
                    </StatusNotice>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : null}
        {open && folder && folderCapability === 'available' && (
          <ProjectAuxiliaryFolders
            draft
            mainPath={folder.path}
            folders={auxiliaryFolders}
            disabled={busy}
            onChoosing={(pending) => {
              working.current = pending;
              setOperation(pending ? 'auxiliary' : null);
            }}
            onChange={async (folders) => {
              setAuxiliaryFolders(folders);
              edited();
            }}
          />
        )}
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
  const [open, setOpen] = useState(false);
  const catalog = useProjectsCatalog((open && !disabled) || Boolean(projectId));
  const native = hostCapability('mobileRuntime');
  const currentDevice = native || catalog.localFoldersAvailable;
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
        destroyOnHidden
        content={
          <PickerPopoverDialog
            className="sess-project-picker"
            aria-label={label}
            onDismiss={() => {
              setOpen(false);
              triggerRef.current?.focus();
            }}
          >
            <label className="sess-project-search">
              <UnifiedSearchInput
                presentation="picker"
                variant="borderless"
                classNames={{ prefix: 'sess-project-search-icon' }}
                autoFocus
                aria-label={interfaceCopy('搜索项目')}
                placeholder={interfaceCopy('搜索项目')}
                value={search}
                onChange={(value) => setSearch(value)}
              />
            </label>
            <div
              className="sess-project-picker-list keeco-action-list"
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
                  <ProjectMark appearance={project.appearance} size={18} />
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
            <div className="sess-project-picker-footer keeco-action-list">
              {selected ? (
                <ProjectFileEntry project={selected} onOpen={() => setOpen(false)} />
              ) : null}
              {allowCreate && catalog.available && catalog.localFoldersAvailable && !native ? (
                <ControlButton
                  type="text"
                  htmlType="button"
                  className="sess-project-option"
                  disabled={openingFolder}
                  aria-label={
                    openingFolder ? interfaceCopy('正在打开…') : interfaceCopy('打开本地文件夹')
                  }
                  aria-description={interfaceCopy(
                    '关联后，项目可在此文件夹中读取、新建、修改和删除文件。'
                  )}
                  onClick={() => void openFolderProject()}
                >
                  <FolderOpen size={18} aria-hidden />
                  {openingFolder ? interfaceCopy('正在打开…') : interfaceCopy('打开本地文件夹')}
                  <FolderAccessBadge access="write" />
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
                  <Plus size={18} aria-hidden />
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
          </PickerPopoverDialog>
        }
      >
        <ControlButton
          type="text"
          htmlType="button"
          className="sess-project-trigger"
          ref={triggerRef}
          aria-label={label}
          aria-haspopup="dialog"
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
        selected.localFolder && !native ? (
          <LocalProjectContext
            key={`${selected.id}:${selected.localFolder.path}`}
            project={selected}
          />
        ) : (
          <span
            className="sess-project-local-context"
            title={currentDevice ? undefined : window.location.host}
          >
            <Monitor size={14} />
            {catalog.loading
              ? interfaceCopy('读取环境…')
              : catalog.error
                ? interfaceCopy('环境未知')
                : currentDevice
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
      <ProjectFolderSummary project={project} />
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
