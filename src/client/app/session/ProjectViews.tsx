import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { memoryScopeHref } from '@keeco/plugins/memory/client/sections';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { ContentState } from '@keeco/components/basic/ContentState';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import type { ProjectView, ProjectWorkspaceStateView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { Modal, Dropdown, IconButton, Button as TextButton } from '@keeco/components/basic';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import {
  Archive,
  ArrowLeft,
  MessageSquare,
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
import { FolderAccessBadge } from './FolderAccessBadge';
import { ProjectPanels } from './ProjectPanels';
import { MobileProjectOverview, MobileProjectFiles } from './MobileProjects';
import { isDesktopHome } from '../desktop/isDesktopHome';
import { mobileSessionTime } from '../desktop/mobileSessionTime';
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
  const mobile = useMobileForm();
  const { previous, back, backTo } = useRouteReturn();
  const native = hostCapability('mobileRuntime');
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
        'files',
        'memory',
        ...(native ? [] : ['templates', 'changes', 'highlights']),
        contribution?.key
      ].includes(next ?? '')
        ? next!
        : 'sessions'
    );
  }, [requestedView, projectId, contribution?.key, native]);
  function viewHref(next: string) {
    const params = new URLSearchParams(location.search);
    params.set('project', projectId);
    params.set('tab', next);
    return '/projects?' + params;
  }
  function selectView(next: string) {
    if (embedded) {
      onTabChange?.(next);
      return;
    }
    setView(next);
    navigate(viewHref(next));
  }
  const sessionOrigin = mobile ? { sessionReturnTo: projectManagementHref(projectId) } : undefined;
  function startConversation() {
    const href = projectHref(projectId) + '&compose=1';
    if (sessionOrigin) navigate(href, { state: sessionOrigin });
    else navigate(href);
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
        if (error instanceof ApiError && [401, 403].includes(error.status)) setProject(undefined);
        // A deleted or access-revoked project must not retry-storm from the
        // dock panel; the host closes the tab on the first authoritative read.
        if (error instanceof ApiError && error.status === 404) onUnavailable?.();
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
        if (!active) return;
        if (cause instanceof ApiError && [401, 403].includes(cause.status)) setSessions([]);
        setSessionsError(message(cause));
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
          onBrowse={() =>
            navigate(
              memoryScopeHref('project', project.id),
              native ? { state: { fromMemoryCatalog: true } } : undefined
            )
          }
          active={!native && project.lifecycle === 'active'}
        />
      ) : null}
      {view === 'highlights' ? <ProjectHighlights projectId={project.id} /> : null}
      {view === 'files' ? (
        <div className="project-files-mount" id={'project-files-' + project.id} tabIndex={-1}>
          {!native && !project.localFolder && project.lifecycle === 'active' ? (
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
          {native ? (
            <MobileProjectFiles project={project} settingsHref={viewHref('settings')} />
          ) : (
            <ProjectFiles
              key={project.id}
              projectId={project.id}
              folderPath={project.localFolder?.path}
              archived={project.lifecycle !== 'active'}
            />
          )}
        </div>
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
          {/* The header dates only the last update; the project read also
              returns createdAt, which the settings view must keep. */}
          <p className="sess-muted">
            {interfaceCopy('创建于 {{time}}', { time: formatDateTime(project.createdAt) })}
            {' · '}
            {interfaceCopy('更新于 {{time}}', { time: formatDateTime(project.updatedAt) })}
          </p>
          {!native && (
            <ProjectFolderSettings
              project={project}
              onChanged={setProject}
              onBrowse={() => selectView('files')}
            />
          )}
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
          {shownSessions.length > 0 && (
            <ul className="project-session-list" role="list">
              {shownSessions.map((item) => {
                const title = item.title || interfaceCopy('未命名会话');
                return (
                  <li key={item.id}>
                    <SessionProjectMenu session={{ ...item, projectId }} alwaysShowActions>
                      <Link
                        className="project-session-card"
                        draggable={false}
                        to={'/session/' + encodeURIComponent(item.id)}
                        state={sessionOrigin}
                      >
                        {!mobile && (
                          <MessageSquare className="project-session-icon" size={18} aria-hidden />
                        )}
                        <span className="project-session-card-heading">
                          <span className="project-session-card-title" title={title}>
                            {title}
                          </span>
                        </span>
                        <span className="project-session-card-meta">
                          <NativeAgentBadge
                            fallback={item.scheduledTask ? 'automation' : 'keeco'}
                            source={item.externalAgent}
                          />
                          {item.lifecycle === 'archived' && (
                            <span className="project-session-card-status">
                              {interfaceCopy('已归档')}
                            </span>
                          )}
                          <time dateTime={item.updatedAt}>
                            {mobile
                              ? mobileSessionTime(item.updatedAt)
                              : new Date(item.updatedAt).toLocaleDateString(interfaceLocale())}
                          </time>
                        </span>
                      </Link>
                    </SessionProjectMenu>
                  </li>
                );
              })}
            </ul>
          )}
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
  const projectMenu = project && (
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
        className="project-detail-menu"
        label={interfaceCopy('项目操作')}
        aria-haspopup="menu"
        icon={<MoreHorizontal size={18} aria-hidden />}
      />
    </Dropdown>
  );
  const views = [
    { key: 'sessions', label: interfaceCopy('会话') },
    { key: 'files', label: interfaceCopy('文件') },
    ...(!native ? [{ key: 'changes', label: interfaceCopy('变更') }] : []),
    { key: 'memory', label: interfaceCopy('记忆') },
    ...(native
      ? []
      : [
          { key: 'templates', label: interfaceCopy('模板') },
          { key: 'highlights', label: interfaceCopy('收藏') }
        ]),
    ...(contribution ? [{ key: contribution.key, label: contribution.label }] : []),
    ...(view === 'settings' ? [settingsView] : [])
  ];
  const title = project?.name ?? interfaceCopy('项目');
  const mobileOverview = mobile && view === 'sessions' && Boolean(project);
  const mobileSubview = mobile && view !== 'sessions';
  const fromHome = mobile && previous && isDesktopHome(previous);
  const projectBack = {
    label: interfaceCopy(fromHome ? '返回首页' : '全部项目'),
    onBack:
      fromHome || (mobile && previous && previous.pathname + previous.search === backHref)
        ? back
        : () => navigate(backHref)
  };
  function returnToOverview() {
    const returned = backTo(({ pathname, search }) => {
      const params = new URLSearchParams(search);
      return (
        pathname === '/projects' &&
        params.get('project') === projectId &&
        (params.get('tab') ?? 'sessions') === 'sessions'
      );
    });
    if (!returned) selectView('sessions');
  }
  const { hoisted, chrome } = useMobilePageChrome(
    {
      title: mobileSubview ? (
        <span className="mobile-project-page-title">
          {view === 'files'
            ? interfaceCopy('项目文件')
            : views.find((item) => item.key === view)?.label}
        </span>
      ) : (
        title
      ),
      back: mobileSubview
        ? { onBack: returnToOverview, label: interfaceCopy('项目空间') }
        : projectBack,
      actions: mobileSubview ? undefined : projectMenu
    },
    !mobileOverview
  );
  const failure = error && (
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
  );
  if (mobileOverview && project)
    return (
      <section className="mobile-project-overview" aria-label={interfaceCopy('项目详情')}>
        <MobileProjectOverview
          project={project}
          settingsHref={viewHref('settings')}
          back={projectBack}
          listHref={backHref}
          views={views}
          onView={selectView}
          startConversation={startConversation}
          search={search}
          onSearch={setSearch}
        >
          {failure}
          {panelContent}
        </MobileProjectOverview>
      </section>
    );
  return (
    <section
      className="sess-project-overview"
      data-project-view={view}
      aria-label={interfaceCopy('项目详情')}
    >
      {chrome}
      <header className="project-detail-heading" data-mobile-hoisted={hoisted || undefined}>
        {!hoisted && (
          <>
            <IconButton
              className="project-detail-back"
              label={interfaceCopy('全部项目')}
              icon={<ArrowLeft size={20} aria-hidden />}
              onClick={() => navigate(backHref)}
            />
            <span className="project-section-title">
              {view === 'sessions'
                ? interfaceCopy('项目会话')
                : view === 'files'
                  ? interfaceCopy('项目文件')
                  : views.find((item) => item.key === view)?.label}
            </span>
            <div className="project-detail-identity">
              {project && <ProjectMark appearance={project.appearance} size={24} />}
              <h1 className="sess-project-title">{title}</h1>
            </div>
          </>
        )}
        {project && !mobileSubview && (
          <>
            {/* The menu sits before the wrapping rows so the tool panel's header
                keeps it on the title row; the grid areas place it regardless. */}
            {!hoisted && projectMenu}
            {(view !== 'files' || project.externalAgent) && (
              <div className="project-detail-meta">
                {view !== 'files' && (
                  <span className="project-detail-path" title={project.localFolder?.path}>
                    {project.localFolder?.path ?? interfaceCopy('未关联文件夹')}
                  </span>
                )}
                {view !== 'files' &&
                  project.localFolder &&
                  !native &&
                  project.lifecycle === 'active' && <FolderAccessBadge access="write" />}
                <NativeAgentBadge source={project.externalAgent} />
                {view !== 'files' && (
                  <span className="project-detail-count">
                    {interfaceCopy('{{count}} 个会话', { count: project.sessionCount })}
                  </span>
                )}
                {view !== 'files' && (
                  <time className="project-detail-updated" dateTime={project.updatedAt}>
                    {interfaceCopy('更新于 {{time}}', { time: formatDateTime(project.updatedAt) })}
                  </time>
                )}
              </div>
            )}
            <ViewTabs
              id={viewId}
              panelId={`${viewId}-panel`}
              label={interfaceCopy('项目详情')}
              appearance="pills"
              value={view}
              onChange={selectView}
              items={views}
            />
          </>
        )}
      </header>
      {failure}
      {!project && !error ? (
        <StatusNotice as="p" tone="info" className="sess-muted" role="status">
          {interfaceCopy('读取项目…')}
        </StatusNotice>
      ) : null}
      {project ? (
        <>
          {view === 'sessions' && (
            <ListToolbar
              className="project-detail-toolbar"
              divided
              actions={
                <TextButton
                  type="primary"
                  icon={<Plus size={16} aria-hidden />}
                  disabled={project.lifecycle !== 'active'}
                  onClick={startConversation}
                >
                  {interfaceCopy('新建会话')}
                </TextButton>
              }
            >
              {sessions.length > 0 && (
                <UnifiedSearchInput
                  className="project-detail-search"
                  aria-label={interfaceCopy('搜索项目会话')}
                  placeholder={interfaceCopy('搜索项目会话')}
                  value={search}
                  onChange={setSearch}
                />
              )}
            </ListToolbar>
          )}
          <div
            className="project-detail-panel"
            role={mobileSubview ? 'region' : 'tabpanel'}
            id={`${viewId}-panel`}
            aria-label={mobileSubview ? project.name : undefined}
            aria-labelledby={mobileSubview ? undefined : `${viewId}-${view}-tab`}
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
          {deleting && project ? (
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
  folderPath,
  archived = false
}: {
  projectId: string;
  folderPath?: string | undefined;
  archived?: boolean;
}) {
  const host = useProjectOpen();
  const openFile = useFileOpen();
  const [selected, select] = useState<ProjectSelection>();
  if (host)
    return (
      <ProjectFilesNavigation projectId={projectId} folderPath={folderPath} archived={archived} />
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
          folderPath={folderPath}
          archived={archived}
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
        {state?.lastCommand?.at && (
          <>
            {' · '}
            <time dateTime={state.lastCommand.at}>{formatDateTime(state.lastCommand.at)}</time>
          </>
        )}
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
