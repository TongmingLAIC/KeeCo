import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { memoryScopeHref } from '@keeco/plugins/memory/client/sections';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ContentState } from '@keeco/components/basic/ContentState';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import type { ProjectView, ProjectWorkspaceStateView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Modal, Dropdown, IconButton, Button as TextButton } from '@keeco/components/basic';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import {
  Archive,
  ChevronLeft,
  GitBranch,
  History,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2
} from 'lucide-react';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  FileOpenProvider,
  useFileOpen,
  useProjectOpen
} from '../../shared/pluginUI/fileNavigation';
import { ProjectFilesNavigation } from '@keeco/plugins/projects/client/workspace/ProjectFilesNavigation';
import { ProjectFileReader } from '@keeco/plugins/projects/client/workspace/ProjectFileEditor';
import { ProjectReferencePreview } from '@keeco/plugins/projects/client/workspace/ProjectReferencePreview';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { HighlightsList } from './HighlightsList';
import {
  announceProjectsChanged,
  createProjectWorkspace,
  getProject,
  getProjectWorkspace,
  getProjectWorkspaceDiff,
  getProjectWorkspaceLog,
  listProjectSessions,
  projectHref,
  projectManagementHref,
  updateProject
} from '@keeco/plugins/projects/client/projectApi';
import { ProjectDeleteDialog } from './ProjectDeleteDialog';
import { useProjectsCatalog } from './ProjectControls';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { defaultProjectAppearance, type ProjectAppearance } from '@keeco/contracts';
import { ProjectAppearancePicker, ProjectMark } from './ProjectAppearance';
import { ProjectFolderSettings } from './ProjectFolderSettings';
import { ProjectPanels } from './ProjectPanels';
import './projects.css';
import './SessionHighlightsCard.css';
import { SessionProjectDialog, SessionProjectMenu } from './SessionProjectMenu';

const message = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');

export { ProjectNavigation } from './ProjectNavigation';

export function ProjectDetails({
  projectId,
  contribution,
  onAvailability,
  onUnavailable,
  backHref = '/projects',
  embedded = false,
  tab: controlledTab,
  onTabChange
}: {
  projectId: string;
  backHref?: string;
  onAvailability?: (ready: boolean) => void;
  /** First authoritative 404/403 on the project read: the host retires the view. */
  onUnavailable?: () => void;
  contribution?: { key: string; label: string; content: ReactNode };
  /** Dock-panel mode: view state comes from the host tab instead of the URL. */
  embedded?: boolean;
  tab?: string;
  onTabChange?: (tab: string) => void;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const requestedView = new URLSearchParams(location.search).get('tab');
  const [internalView, setView] = useState('sessions');
  const view = embedded ? (controlledTab ?? 'sessions') : internalView;
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (embedded) return;
    const next = requestedView === 'materials' ? 'files' : requestedView;
    setView(
      [
        'sessions',
        'settings',
        'templates',
        'files',
        'changes',
        'memory',
        'highlights',
        contribution?.key
      ].includes(next ?? '')
        ? next!
        : 'sessions'
    );
  }, [requestedView, projectId, contribution?.key, embedded]);
  function selectView(next: string) {
    if (embedded) {
      onTabChange?.(next);
      return;
    }
    setView(next);
    const params = new URLSearchParams(location.search);
    params.set('project', projectId);
    params.set('tab', next);
    navigate('/projects?' + params);
  }
  function startConversation() {
    navigate(projectHref(projectId) + '&compose=1');
  }
  const [project, setProject] = useState<ProjectView>();
  useEffect(() => {
    setProject(undefined);
    setSessions([]);
  }, [projectId]);
  const [sessions, setSessions] = useState<
    Awaited<ReturnType<typeof listProjectSessions>>['sessions']
  >([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [appearance, setAppearance] = useState<ProjectAppearance>(defaultProjectAppearance);
  const nameFieldId = useId();
  const viewId = useId();
  const [busy, setBusy] = useState(false);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const changed = () => setReload((value) => value + 1);
    window.addEventListener('keeco-projects-changed', changed);
    return () => window.removeEventListener('keeco-projects-changed', changed);
  }, []);
  useEffect(() => {
    let active = true;
    setError('');
    onAvailability?.(false);
    void getProject(projectId)
      .then((result) => {
        if (!active) return;
        setProject(result.project);
        onAvailability?.(result.project.lifecycle === 'active');
      })
      .catch((error) => {
        if (!active) return;
        setError(message(error));
        // A deleted or access-revoked project must not retry-storm from the
        // dock panel; the host closes the tab on the first authoritative read.
        if (error instanceof ApiError && (error.status === 404 || error.status === 403))
          onUnavailable?.();
      });
    return () => {
      active = false;
    };
  }, [projectId, reload, onAvailability, onUnavailable]);
  useEffect(() => {
    let active = true;
    setSessionsLoading(true);
    setSessionsError('');
    void listProjectSessions(projectId)
      .then((result) => {
        if (active) setSessions(result.sessions);
      })
      .catch((cause) => {
        if (active) setSessionsError(message(cause));
      })
      .finally(() => {
        if (active) setSessionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, reload]);
  async function save(
    changes: Partial<Pick<ProjectView, 'name' | 'description' | 'lifecycle' | 'appearance'>>
  ) {
    if (!project || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await updateProject(project, changes);
      setProject(result.project);
      setEditing(false);
      onAvailability?.(result.project.lifecycle === 'active');
      announceProjectsChanged();
    } catch (error) {
      setError(message(error));
      if (changes.lifecycle === 'archived') throw error;
    } finally {
      setBusy(false);
    }
  }
  function editProject() {
    if (!project) return;
    setName(project.name);
    setDescription(project.description);
    setAppearance(project.appearance ?? defaultProjectAppearance);
    setEditing(true);
  }
  /** Empty-state guide: bind a fresh default workspace to this unbound project. */
  async function createWorkspace() {
    if (!project || workspaceBusy || busy) return;
    setWorkspaceBusy(true);
    setError('');
    try {
      const result = await createProjectWorkspace(project);
      setProject(result.project);
      announceProjectsChanged();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setWorkspaceBusy(false);
    }
  }
  const shownSessions = [...sessions]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .filter((item) => item.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  function sessionEntries(items: typeof sessions) {
    return items.map((item) => (
      <SessionProjectMenu key={item.id} session={{ ...item, projectId }}>
        <Link
          className="sess-history-entry"
          draggable={false}
          to={'/session/' + encodeURIComponent(item.id)}
        >
          <span>
            {item.title || interfaceCopy('未命名会话')}
            {item.lifecycle === 'archived' ? <small>{interfaceCopy(' · 已归档')}</small> : null}
          </span>
          <NativeAgentBadge
            fallback={item.scheduledTask ? 'automation' : 'keeco'}
            source={item.externalAgent}
          />
          <small>{new Date(item.updatedAt).toLocaleDateString(interfaceLocale())}</small>
        </Link>
      </SessionProjectMenu>
    ));
  }
  const panelContent = project ? (
    <div className="sess-project-panel-content">
      {contribution && view === contribution.key ? contribution.content : null}
      {view === 'templates' && (
        <section className="project-detail-module">
          <h2>{interfaceCopy('项目模板库')}</h2>
          <PluginSurface
            key={project.id}
            slot="market.section"
            id="templates"
            project={{ id: project.id, active: project.lifecycle === 'active' }}
          />
        </section>
      )}
      {view === 'memory' ? (
        <ProjectPanels
          key={project.id}
          projectId={project.id}
          onBrowse={() => navigate(memoryScopeHref('project', project.id))}
          active={project.lifecycle === 'active'}
        />
      ) : null}
      {view === 'highlights' ? <ProjectHighlights projectId={project.id} /> : null}
      {view === 'files' ? (
        <>
          <div className="project-files-location">
            <span>{project.localFolder?.path ?? interfaceCopy('未关联文件夹')}</span>
            <TextButton type="text" onClick={() => selectView('settings')}>
              {interfaceCopy('项目设置')}
            </TextButton>
          </div>
          {!project.localFolder && project.lifecycle === 'active' ? (
            <StatusNotice as="div" tone="info" role="status">
              <p>
                {interfaceCopy(
                  '还没有工作目录。可以按默认根盘策略创建一个项目工作区，也可以在项目设置中选择已有文件夹。'
                )}
              </p>
              <TextButton
                variant="outlined"
                disabled={workspaceBusy || busy}
                onClick={() => void createWorkspace()}
              >
                {interfaceCopy('创建默认工作区')}
              </TextButton>
            </StatusNotice>
          ) : null}
          <div className="project-files-mount" id={'project-files-' + project.id} tabIndex={-1}>
            <ProjectFiles
              key={project.id}
              projectId={project.id}
              archived={project.lifecycle !== 'active'}
              workspaceMissing={!project.localFolder}
            />
          </div>
        </>
      ) : null}
      {view === 'changes' ? <ProjectWorkspacePanel projectId={project.id} /> : null}
      {view === 'settings' ? (
        <section className="sess-project-settings project-detail-module">
          <h2>{interfaceCopy('项目设置')}</h2>
          <div className="project-detail-settings-actions">
            <TextButton
              variant="outlined"
              icon={<Pencil size={14} aria-hidden />}
              disabled={busy}
              onClick={editProject}
            >
              {interfaceCopy('编辑')}
            </TextButton>
            {project.lifecycle === 'active' ? (
              <ConfirmActionButton
                variant="outlined"
                disabled={busy}
                icon={<Archive size={14} />}
                confirmTitle={interfaceCopy('归档“{{v0}}”？', { v0: project.name })}
                confirmContent={
                  interfaceCopy('归档后暂停在项目中继续工作，历史会话与资料保留，可随时恢复。') +
                  (project.localFolder?.path
                    ? interfaceCopy('项目工作区目录会保留在磁盘上：{{v0}}', {
                        v0: project.localFolder.path
                      })
                    : '')
                }
                onConfirm={() => save({ lifecycle: 'archived' })}
              >
                {interfaceCopy('归档')}
              </ConfirmActionButton>
            ) : (
              <TextButton
                variant="outlined"
                disabled={busy}
                onClick={() => void save({ lifecycle: 'active' })}
              >
                {interfaceCopy('恢复')}
              </TextButton>
            )}
            <TextButton
              variant="outlined"
              danger
              icon={<Trash2 size={14} aria-hidden />}
              disabled={busy}
              onClick={() => setDeleting(true)}
            >
              {interfaceCopy('删除')}
            </TextButton>
          </div>
          <h3>{interfaceCopy('项目说明')}</h3>
          <p className="sess-project-description">
            {project.description || interfaceCopy('尚未填写项目说明')}
          </p>
          <ProjectFolderSettings
            project={project}
            onChanged={setProject}
            onBrowse={() => selectView('files')}
          />
        </section>
      ) : null}
      {project.lifecycle === 'archived' ? (
        <p className="sess-muted">
          {interfaceCopy('项目已归档，历史会话仍然保留。恢复后可以继续工作。')}
        </p>
      ) : null}
      {view === 'sessions' ? (
        <div className="sess-project-sessions">
          {sessionsLoading ? <p role="status">{interfaceCopy('读取会话…')}</p> : null}
          {sessionsError ? (
            <StatusNotice as="p" tone="error" role="alert">
              {sessionsError}
              <TextButton onClick={() => setReload((value) => value + 1)}>
                {interfaceCopy('重试')}
              </TextButton>
            </StatusNotice>
          ) : null}
          {sessionEntries(shownSessions)}
        </div>
      ) : null}
      {view === 'sessions' && !sessionsLoading && !sessionsError && !shownSessions.length ? (
        <ContentState
          layout="fill"
          title={search.trim() ? interfaceCopy('没有匹配的会话') : interfaceCopy('还没有项目会话')}
          actions={
            search.trim() ? (
              <TextButton onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</TextButton>
            ) : undefined
          }
        />
      ) : null}
    </div>
  ) : null;
  const settingsView = { key: 'settings', label: interfaceCopy('项目设置') };
  const views = [
    { key: 'sessions', label: interfaceCopy('会话') },
    { key: 'files', label: interfaceCopy('文件') },
    { key: 'changes', label: interfaceCopy('变更') },
    { key: 'memory', label: interfaceCopy('记忆') },
    { key: 'templates', label: interfaceCopy('模板') },
    { key: 'highlights', label: interfaceCopy('收藏') },
    ...(contribution ? [{ key: contribution.key, label: contribution.label }] : []),
    ...(view === 'settings' ? [settingsView] : [])
  ];
  return (
    <section className="sess-project-overview" aria-label={interfaceCopy('项目详情')}>
      <header className="project-detail-heading">
        {!embedded && (
          <IconButton
            label={interfaceCopy('全部项目')}
            icon={<ChevronLeft size={20} aria-hidden />}
            onClick={() => navigate(backHref)}
          />
        )}
        <div className="project-detail-name">
          <h1 className="sess-project-title">
            {project && <ProjectMark appearance={project.appearance} size={24} />}
            {project?.name ?? interfaceCopy('项目')}
          </h1>
          {project && <NativeAgentBadge source={project.externalAgent} />}
        </div>
        {project && (
          <Dropdown
            autoFocus
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [
                settingsView,
                {
                  key: 'delete',
                  label: interfaceCopy('删除项目'),
                  danger: true
                }
              ],
              onClick: ({ key }) => {
                if (key === 'delete') setDeleting(true);
                else selectView(key);
              }
            }}
          >
            <IconButton
              label={interfaceCopy('项目操作')}
              aria-haspopup="menu"
              icon={<MoreHorizontal size={18} aria-hidden />}
            />
          </Dropdown>
        )}
      </header>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
          <TextButton
            autoInsertSpace={false}
            className="sess-text-button"
            onClick={() => setReload((v) => v + 1)}
            type="text"
          >
            {interfaceCopy('刷新')}
          </TextButton>
        </StatusNotice>
      ) : null}
      {!project && !error ? (
        <StatusNotice as="p" tone="info" className="sess-muted" role="status">
          {interfaceCopy('读取项目…')}
        </StatusNotice>
      ) : null}
      {project ? (
        <>
          <ListToolbar
            className="project-detail-toolbar"
            divided
            actions={
              view === 'sessions' ? (
                <TextButton
                  type="primary"
                  icon={<Plus size={16} aria-hidden />}
                  disabled={project.lifecycle !== 'active'}
                  onClick={startConversation}
                >
                  {interfaceCopy('新建会话')}
                </TextButton>
              ) : undefined
            }
          >
            <ViewTabs
              id={viewId}
              panelId={`${viewId}-panel`}
              label={interfaceCopy('项目详情')}
              appearance="pills"
              value={view}
              onChange={selectView}
              items={views}
            />
            {view === 'sessions' && sessions.length > 0 && (
              <UnifiedSearchInput
                className="project-detail-search"
                aria-label={interfaceCopy('搜索项目会话')}
                placeholder={interfaceCopy('搜索项目会话')}
                value={search}
                onChange={setSearch}
              />
            )}
          </ListToolbar>
          <div
            className="project-detail-panel"
            role="tabpanel"
            id={`${viewId}-panel`}
            aria-labelledby={`${viewId}-${view}-tab`}
            tabIndex={0}
          >
            {panelContent}
          </div>
          <Modal
            title={interfaceCopy('编辑项目')}
            open={editing}
            onCancel={() => {
              if (!busy) setEditing(false);
            }}
            onOk={() => void save({ name: name.trim(), description, appearance })}
            okText={interfaceCopy('保存')}
            cancelText={interfaceCopy('取消')}
            confirmLoading={busy}
            okButtonProps={{ disabled: !name.trim() }}
          >
            <div className="sess-project-form">
              <div className="sess-project-name-field">
                <label htmlFor={nameFieldId}>{interfaceCopy('项目名称')}</label>
                <TextInput
                  id={nameFieldId}
                  maxLength={120}
                  value={name}
                  disabled={busy}
                  prefix={
                    <ProjectAppearancePicker
                      value={appearance}
                      onChange={setAppearance}
                      disabled={busy}
                    />
                  }
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <label>
                {interfaceCopy('项目说明')}
                <MultilineInput
                  rows={7}
                  maxLength={12000}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
              {error ? (
                <StatusNotice as="p" tone="error" role="alert">
                  {error}
                </StatusNotice>
              ) : null}
            </div>
          </Modal>
          {deleting ? (
            <ProjectDeleteDialog
              project={project}
              onClose={() => setDeleting(false)}
              onDeleted={() => {
                setDeleting(false);
                navigate(backHref);
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

type ProjectSelection =
  | { kind: 'file'; path: string }
  | { kind: 'reference'; id: string; title: string }
  | { kind: 'git' };

export function ProjectFiles({
  projectId,
  archived = false,
  workspaceMissing = false
}: {
  projectId: string;
  archived?: boolean;
  workspaceMissing?: boolean;
}) {
  const host = useProjectOpen();
  const openFile = useFileOpen();
  const [selected, select] = useState<ProjectSelection>();
  if (host)
    return (
      <ProjectFilesNavigation
        projectId={projectId}
        archived={archived}
        workspaceMissing={workspaceMissing}
        presentation="directory"
      />
    );
  const title =
    selected?.kind === 'file'
      ? selected.path.split('/').at(-1)!
      : selected?.kind === 'reference'
        ? selected.title
        : interfaceCopy('源代码管理');
  const close = () => select(undefined);
  return (
    <FileOpenProvider
      openFile={openFile ?? (() => false)}
      project={{
        openProjectFile: (_, path) => select({ kind: 'file', path }),
        openProjectReference: (_, id, title) => select({ kind: 'reference', id, title }),
        openProjectFiles: close,
        openGit: () => select({ kind: 'git' }),
        beforeFileChange: async () => true,
        fileMoved: (_, from, to) =>
          select((current) =>
            current?.kind === 'file' &&
            (current.path === from || current.path.startsWith(from + '/'))
              ? { kind: 'file', path: to + current.path.slice(from.length) }
              : current
          ),
        fileRemoved: (_, path) =>
          select((current) =>
            current?.kind === 'file' &&
            (current.path === path || current.path.startsWith(path + '/'))
              ? undefined
              : current
          )
      }}
    >
      <div className="project-management-files">
        <ProjectFilesNavigation
          projectId={projectId}
          archived={archived}
          workspaceMissing={workspaceMissing}
          presentation="directory"
          selectedPath={
            selected?.kind === 'file'
              ? selected.path
              : selected?.kind === 'reference'
                ? '/reference/' + selected.id
                : undefined
          }
          onReturn={close}
          previewContent={
            selected && (
              <>
                {selected.kind !== 'file' && (
                  <MaterialDetailHeader
                    title={title}
                    backLabel={interfaceCopy('返回文件列表')}
                    onBack={close}
                    icon={selected.kind !== 'git' && <FileTypeIcon name={title} />}
                  />
                )}
                {selected.kind === 'file' ? (
                  <ProjectFileReader
                    key={selected.path}
                    projectId={projectId}
                    path={selected.path}
                    onBack={close}
                  />
                ) : selected.kind === 'reference' ? (
                  <ProjectReferencePreview projectId={projectId} materialId={selected.id} />
                ) : (
                  <StandaloneProjectWorkspacePanel projectId={projectId} />
                )}
              </>
            )
          }
        />
      </div>
    </FileOpenProvider>
  );
}

/**
 * Project Highlights: the project-level projection of the same
 * rows — session highlights of the project's sessions plus project-scope
 * marks. Featured (精选) entries pin to the top; organizers curate here.
 */
export function ProjectHighlights({ projectId }: { projectId: string }) {
  useInterfaceLanguage();
  return <HighlightsList scope={{ kind: 'project', id: projectId }} />;
}

/** Recorded branch/dirty/last-command facts plus live diff and history readback. */
export function ProjectWorkspacePanel({ projectId }: { projectId: string }) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  return host ? (
    <TextButton type="text" onClick={() => host.openGit(projectId)}>
      <GitBranch size={14} />
      {interfaceCopy('源代码管理')}
    </TextButton>
  ) : (
    <StandaloneProjectWorkspacePanel projectId={projectId} />
  );
}
function StandaloneProjectWorkspacePanel({ projectId }: { projectId: string }) {
  useInterfaceLanguage();
  const [state, setState] = useState<ProjectWorkspaceStateView | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [dirtyFiles, setDirtyFiles] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [diff, setDiff] = useState<{ patch: string; truncated: boolean } | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [log, setLog] = useState<string[] | null>(null);
  const [logBusy, setLogBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setUnavailable(false);
    setError('');
    void getProjectWorkspace(projectId)
      .then((result) => {
        if (!active) return;
        setState(result.state);
        setBranch(result.status.branch);
        setDirtyFiles(result.status.dirtyFiles);
      })
      .catch((cause) => {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 503) setUnavailable(true);
        else setError(message(cause));
      });
    return () => {
      active = false;
    };
  }, [projectId]);
  async function showDiff() {
    setDiffBusy(true);
    setError('');
    try {
      const result = await getProjectWorkspaceDiff(projectId);
      setDiff({ patch: result.patch, truncated: result.truncated });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDiffBusy(false);
    }
  }
  async function showLog() {
    setLogBusy(true);
    setError('');
    try {
      const result = await getProjectWorkspaceLog(projectId);
      setLog(result.entries);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLogBusy(false);
    }
  }
  if (unavailable)
    return (
      <section className="sess-project-workspace" aria-label={interfaceCopy('执行工作区')}>
        <h3>
          <GitBranch size={14} /> {interfaceCopy(' 执行工作区')}
        </h3>
        <p className="sess-muted">
          {interfaceCopy('项目执行目录未配置，暂不能运行程序或使用 Git。')}
        </p>
      </section>
    );
  return (
    <section className="sess-project-workspace" aria-label={interfaceCopy('执行工作区')}>
      <h3>
        <GitBranch size={14} /> {interfaceCopy(' 执行工作区')}
      </h3>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      <p className="sess-muted">
        {interfaceCopy('分支 ')}
        {branch ?? '—'} {interfaceCopy(' · 未提交变更 ')}
        {dirtyFiles} {interfaceCopy(' 项')}
        {state?.lastCommand
          ? interfaceCopy(' · 最近命令 {{v0}}（exit {{v1}}）', {
              v0: state.lastCommand.command,
              v1:
                state.lastCommand.exitCode === null
                  ? interfaceCopy('未正常退出')
                  : state.lastCommand.exitCode
            })
          : ''}
      </p>
      <div className="sess-project-workspace-actions">
        <TextButton
          autoInsertSpace={false}
          className="sess-text-button"
          disabled={diffBusy}
          onClick={() => void showDiff()}
          type="text"
        >
          {interfaceCopy('查看差异')}
        </TextButton>
        <TextButton
          autoInsertSpace={false}
          className="sess-text-button"
          disabled={logBusy}
          onClick={() => void showLog()}
          type="text"
        >
          <History size={14} /> {interfaceCopy(' 提交历史')}
        </TextButton>
      </div>
      {diff ? (
        diff.patch ? (
          <>
            <pre className="sess-project-diff">{diff.patch.slice(0, 64_000)}</pre>
            {diff.patch.length > 64_000 || diff.truncated ? (
              <p className="sess-muted">
                {interfaceCopy('差异内容较长，仅显示开头部分；可在会话中请求读取完整差异。')}
              </p>
            ) : null}
          </>
        ) : (
          <p className="sess-muted">{interfaceCopy('工作区与最近提交没有差异。')}</p>
        )
      ) : null}
      {log ? (
        log.length ? (
          <ul className="sess-project-log">
            {log.map((entry) => (
              <li key={entry}>
                <code>{entry}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p className="sess-muted">{interfaceCopy('还没有提交记录。')}</p>
        )
      ) : null}
    </section>
  );
}

export function ProjectAssignment({
  sessionId,
  title = interfaceCopy('当前会话'),
  projectId,
  disabled,
  onChanged
}: {
  sessionId: string;
  title?: string;
  projectId?: string | null;
  revision: number;
  disabled: boolean;
  onChanged: () => void;
}) {
  useInterfaceLanguage();
  const catalog = useProjectsCatalog();
  const panel = useWorkspaceMainTabs();
  const [action, setAction] = useState<'choose' | 'remove'>();
  if (!catalog.available) return null;
  return (
    <div className="sess-project-assignment">
      {projectId ? (
        <Link
          className="sess-text-button"
          to={projectManagementHref(projectId)}
          onClick={(event) => {
            // The unified workspace opens the project details main tab in place
            // instead of leaving the conversation for the projects window.
            if (!panel) return;
            event.preventDefault();
            panel.openProject(projectId);
          }}
        >
          {catalog.projects.find((project) => project.id === projectId)?.name ??
            interfaceCopy('打开项目')}
        </Link>
      ) : (
        <span>{interfaceCopy('独立会话')}</span>
      )}
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        className="sess-text-button"
        aria-label={interfaceCopy('移动会话')}
        disabled={disabled}
        onClick={() => setAction('choose')}
        title={disabled ? interfaceCopy('请等待当前任务与排队输入结束后再移动会话。') : undefined}
        type="text"
      >
        {projectId ? interfaceCopy('移动到其他项目') : interfaceCopy('添加到项目')}
      </TextButton>
      {projectId ? (
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          className="sess-text-button"
          disabled={disabled}
          onClick={() => setAction('remove')}
          type="text"
        >
          {interfaceCopy('移出项目')}
        </TextButton>
      ) : null}
      {disabled ? <small>{interfaceCopy('当前有未结束的工作，暂不能移动')}</small> : null}
      {action ? (
        <SessionProjectDialog
          session={{ id: sessionId, title, projectId }}
          remove={action === 'remove'}
          onClose={() => setAction(undefined)}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}
