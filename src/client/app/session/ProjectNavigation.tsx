import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { BrowserActivityIndicator, BrowserActivityRow } from './BrowserActivityIndicator';
import { StateIcon, StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ActivityIndicator,
  SessionActivityIndicator,
  useProjectActivity
} from './SessionActivityIndicator';
import { sessionTitle } from './sessionTitle';
import { SessionHistoryLabel } from './SessionHistoryLabel';
import { SidebarLoading, SidebarLoadingScope } from './SidebarLoading';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  SidebarLink,
  SidebarIconButton,
  SidebarItemButton,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Dropdown, Popover } from '@keeco/components/basic';
import {
  Archive,
  ArchiveRestore,
  ArrowDownAZ,
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUp,
  Clock,
  Folder,
  List,
  ListFilter,
  ListTree,
  MessageSquare,
  Monitor,
  Pin,
  Plus,
  SquarePen
} from 'lucide-react';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useAuth } from '@keeco/shared/auth';
import { ApiError } from '@keeco/shared/api';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { projectHref, projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { readProjectSessionPage, ProjectSessionReadError } from './projectSessionQueries';
import {
  externalAgentNames,
  type ProjectSessionEntry,
  type ProjectSessionQuery
} from '@keeco/contracts';
import { CreateProjectDialog, projectMessage, useProjectsCatalog } from './ProjectControls';
import type { SessionSummary } from './types';
import { ProjectActionsMenu } from './ProjectActionsMenu';
import { ProjectMark } from './ProjectAppearance';
import { projectNavigationGroups, type NavigationProject } from './projectNavigationGroups';
import { SessionProjectMenu } from './SessionProjectMenu';
import type { SidebarDrag } from './sidebarDrag';
import {
  moveSessionToProject,
  organizationIdentity,
  PROJECT_DRAG_TYPE,
  SESSION_DRAG_TYPE,
  readDraggedId,
  reorderedIds
} from './sessionOrganization';
import { isLocalOwner } from '@keeco/shared/auth/subject';

import {
  projectNavigationKey,
  readProjectNavigation,
  type NavigationPreferences,
  type ProjectDisplayMode
} from './projectNavigationPreferences';
export type { ProjectDisplayMode } from './projectNavigationPreferences';

interface ProjectNavigationProps {
  onOpen: () => void;
  beforeNavigate?: () => boolean;
  activeId?: string | null;
  activeProjectId?: string | null;
  onModeChange?: (mode: ProjectDisplayMode) => void;
  reload?: number;
  compactEmpty?: boolean;
  home?: boolean;
  refreshingHistory?: boolean;
  knownSessions?: SessionSummary[];
}

// Standalone project navigation owns its catalog. The session sidebar shares its
// catalog with recent-session labels and its failure scope with the other lists.
export function ProjectNavigation(props: ProjectNavigationProps) {
  const catalog = useProjectsCatalog();
  return (
    <LoadFailureScope>
      <SidebarLoadingScope>
        <SidebarProjects {...props} catalog={catalog} reload={props.reload ?? catalog.revision} />
      </SidebarLoadingScope>
    </LoadFailureScope>
  );
}

export function SidebarProjects({
  catalog,
  onOpen,
  beforeNavigate = () => true,
  activeId,
  activeProjectId,
  onModeChange,
  reload = 0,
  compactEmpty = false,
  home = false,
  refreshingHistory = false,
  knownSessions = []
}: ProjectNavigationProps & { catalog: ReturnType<typeof useProjectsCatalog> }) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const projectListId = useId();
  const [mobileExpanded, setMobileExpanded] = useState<Record<string, boolean>>({});
  const [recentExpanded, setRecentExpanded] = useState<string[]>([]);
  const groupedProjects = useMemo(
    () => projectNavigationGroups(catalog.projects),
    [catalog.projects]
  );
  const navigationId = (id: string) =>
    groupedProjects.find((project) => project.members.some((member) => member.id === id))?.id ?? id;
  const memberIds = (project: NavigationProject) => project.members.map((member) => member.id);
  const isPinned = (project: NavigationProject) =>
    project.members.some((member) => preferences.pinned.includes(member.id));
  const isCollapsed = (project: NavigationProject) =>
    project.members.some((member) => preferences.collapsed.includes(member.id));
  const { user } = useAuth();
  const preferenceKey = projectNavigationKey(user);
  const [preferences, setPreferences] = useState(() => readProjectNavigation(preferenceKey));
  const [creating, setCreating] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [limit, setLimit] = useState(8);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const moving = useRef(false);
  const [movingSession, setMovingSession] = useState(false);
  const identity = organizationIdentity(user);
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    if (new URLSearchParams(location.search).get('navigation') === 'projects')
      setPreferences((current) => ({ ...current, sectionCollapsed: false, mode: 'project' }));
  }, [location.search]);
  const requestedProject = activeProjectId || new URLSearchParams(location.search).get('project');
  const currentProject = requestedProject ? navigationId(requestedProject) : null;
  const currentMemberIds = JSON.stringify(
    groupedProjects
      .find((project) => project.id === currentProject)
      ?.members.map((member) => member.id) ?? []
  );
  useEffect(() => {
    onModeChange?.(mobile ? 'project' : preferences.mode);
  }, [preferences.mode, onModeChange, mobile]);
  useEffect(() => {
    if (!currentProject) return;
    setPreferences((value) => ({
      ...value,
      collapsed: value.collapsed.filter(
        (id) => id !== currentProject && !(JSON.parse(currentMemberIds) as string[]).includes(id)
      )
    }));
  }, [currentProject, currentMemberIds]);
  function change(next: Partial<NavigationPreferences>) {
    setPreferences((value) => {
      const result = { ...value, ...next };
      try {
        localStorage.setItem(preferenceKey, JSON.stringify(result));
      } catch {
        /* current navigation stays usable */
      }
      return result;
    });
  }
  const orderedProjects = [...groupedProjects].sort((a, b) => {
    if (preferences.sort === 'manual') {
      const index = (id: string) =>
        preferences.order.map(navigationId).includes(id)
          ? preferences.order.map(navigationId).indexOf(id)
          : Number.MAX_SAFE_INTEGER;
      const delta = index(a.id) - index(b.id);
      if (delta) return delta;
    }
    return preferences.sort === 'name'
      ? a.name.localeCompare(b.name, interfaceLocale())
      : (
          knownSessions.find((session) =>
            b.members.some((member) => session.projectId === member.id)
          )?.updatedAt ?? b.updatedAt
        ).localeCompare(
          knownSessions.find((session) =>
            a.members.some((member) => session.projectId === member.id)
          )?.updatedAt ?? a.updatedAt
        );
  });
  function reorder(source: string, target: string, after: boolean) {
    const ids = orderedProjects.map((project) => project.id);
    const order = reorderedIds(ids, source, target, after);
    if (order === ids) return;
    const next = { ...preferences, sort: 'manual' as const, order };
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(next));
      setPreferences(next);
      setNotice({ error: false, text: interfaceCopy('项目顺序已保存') });
    } catch {
      setNotice({ error: true, text: interfaceCopy('无法保存项目顺序，请检查浏览器存储后重试。') });
    }
  }
  async function dropSession(sessionId: string, project: NavigationProject) {
    if (moving.current || project.lifecycle !== 'active') return;
    moving.current = true;
    setMovingSession(true);
    setNotice({ error: false, text: interfaceCopy('正在添加到「{{v0}}」…', { v0: project.name }) });
    try {
      await moveSessionToProject(sessionId, project.id, undefined, memberIds(project));
      change({ collapsed: preferences.collapsed.filter((id) => !memberIds(project).includes(id)) });
      setNotice({
        error: false,
        text: interfaceCopy('会话已归入「{{v0}}」', { v0: project.name })
      });
    } catch (cause) {
      setNotice({ error: true, text: projectMessage(cause) });
    } finally {
      moving.current = false;
      setMovingSession(false);
    }
  }
  const projects = orderedProjects.filter(
    (project) => showArchived || project.lifecycle === 'active'
  );
  const pinnedProjects = projects.filter(
    (project) => isPinned(project) && project.lifecycle === 'active'
  );
  const otherProjects = projects.filter((project) => !pinnedProjects.includes(project));
  const visible = otherProjects.slice(0, limit);
  const noProjects = compactEmpty && !catalog.projects.length;
  const emptyCatalog = noProjects && catalog.available && !catalog.error;
  if (noProjects && !knownSessions.length && !creating) {
    if (emptyCatalog && !activeId && !currentProject) return null;
    if (catalog.loading && !emptyCatalog) {
      return <SidebarLoading label={interfaceCopy('正在读取项目…')} />;
    }
  }
  if (currentProject && !visible.some((project) => project.id === currentProject)) {
    const active = otherProjects.find((project) => project.id === currentProject);
    if (active) visible.push(active);
  }
  function renderProjectRow(project: NavigationProject, index: number, list: NavigationProject[]) {
    const pinned = isPinned(project);
    const expanded = mobile
      ? (mobileExpanded[project.id] ?? (home || currentProject === project.id))
      : preferences.mode === 'recent'
        ? recentExpanded.includes(project.id)
        : !isCollapsed(project);
    return (
      <ProjectTreeRow
        key={project.id}
        home={home}
        project={project}
        identity={identity}
        movingSession={movingSession}
        onDropSession={(id) => void dropSession(id, project)}
        onReorder={(id, after) => reorder(id, project.id, after)}
        onMoveUp={index > 0 ? () => reorder(project.id, list[index - 1]!.id, false) : undefined}
        onMoveDown={
          index < list.length - 1 ? () => reorder(project.id, list[index + 1]!.id, true) : undefined
        }
        activeId={currentProject === project.id ? activeId : undefined}
        selected={!activeId && currentProject === project.id}
        expanded={
          expanded && (home || !preferences.sectionCollapsed || pinnedProjects.includes(project))
        }
        onToggle={() => {
          if (mobile) setMobileExpanded((value) => ({ ...value, [project.id]: !expanded }));
          else if (preferences.mode === 'recent')
            setRecentExpanded((value) =>
              value.includes(project.id)
                ? value.filter((id) => id !== project.id)
                : [...value, project.id]
            );
          else
            change({
              collapsed: expanded
                ? [...preferences.collapsed, project.id]
                : preferences.collapsed.filter((id) => !memberIds(project).includes(id))
            });
        }}
        pinned={pinned}
        onPin={() =>
          change({
            pinned: pinned
              ? preferences.pinned.filter((id) => !memberIds(project).includes(id))
              : [...preferences.pinned, project.id]
          })
        }
        onOpen={onOpen}
        beforeNavigate={beforeNavigate}
        reload={reload}
      />
    );
  }
  const refreshStatus = refreshingHistory && (
    <span className="sess-project-refresh" role="status">
      <StateIcon tone="loading" />
      <span className="sess-sr-only">{interfaceCopy('正在读取会话…')}</span>
    </span>
  );
  return (
    <>
      {pinnedProjects.length ? (
        <section className="sess-project-nav" aria-label={interfaceCopy('置顶项目')}>
          <div className="sess-project-heading">
            <h2>{interfaceCopy('置顶项目')}</h2>
          </div>
          {pinnedProjects.map(renderProjectRow)}
        </section>
      ) : null}
      <section className="sess-project-nav" aria-label={interfaceCopy('全部项目')}>
        {home ? null : emptyCatalog ? (
          <div className="sess-project-heading">
            <ControlButton className="sess-project-create-empty" onClick={() => setCreating(true)}>
              <Plus size={16} aria-hidden />
              {interfaceCopy('新建项目')}
            </ControlButton>
            {refreshStatus}
            <BrowserActivityIndicator />
          </div>
        ) : (
          <div className="sess-project-heading">
            <h2>
              <SidebarSectionButton
                htmlType="button"
                className="sess-section-toggle"
                aria-expanded={!preferences.sectionCollapsed}
                aria-controls={projectListId}
                onClick={() => change({ sectionCollapsed: !preferences.sectionCollapsed })}
              >
                {interfaceCopy('全部项目')}
                {preferences.sectionCollapsed ? (
                  <ChevronRight size={13} />
                ) : (
                  <ChevronDown size={13} />
                )}
              </SidebarSectionButton>
            </h2>
            {refreshStatus}
            <BrowserActivityIndicator />
            <div className="sess-project-row-actions">
              <Dropdown
                trigger={['click']}
                menu={{
                  selectable: false,
                  items: [
                    {
                      key: 'project',
                      label: interfaceCopy('分项目显示'),
                      icon: <ListTree size={14} aria-hidden />,
                      extra: preferences.mode === 'project' ? <MenuCheck /> : undefined
                    },
                    {
                      key: 'recent',
                      label: interfaceCopy('合并显示'),
                      icon: <List size={14} aria-hidden />,
                      extra: preferences.mode === 'recent' ? <MenuCheck /> : undefined
                    },
                    { type: 'divider' },
                    {
                      key: 'activity',
                      label: interfaceCopy('按最近活动排序'),
                      icon: <Clock size={14} aria-hidden />,
                      extra: preferences.sort === 'activity' ? <MenuCheck /> : undefined
                    },
                    {
                      key: 'name',
                      label: interfaceCopy('按项目名称排序'),
                      icon: <ArrowDownAZ size={14} aria-hidden />,
                      extra: preferences.sort === 'name' ? <MenuCheck /> : undefined
                    },
                    {
                      key: 'manual',
                      label: interfaceCopy('手动排序'),
                      icon: <ArrowDownUp size={14} aria-hidden />,
                      extra: preferences.sort === 'manual' ? <MenuCheck /> : undefined
                    },
                    {
                      key: 'collapse',
                      label: interfaceCopy('全部折叠'),
                      icon: <ChevronsUp size={14} aria-hidden />
                    },
                    { type: 'divider' },
                    {
                      key: 'archive',
                      label: showArchived
                        ? interfaceCopy('隐藏归档项目')
                        : interfaceCopy('查看已归档项目'),
                      icon: showArchived ? (
                        <ArchiveRestore size={14} aria-hidden />
                      ) : (
                        <Archive size={14} aria-hidden />
                      )
                    }
                  ],
                  onClick: ({ key }) => {
                    if (key === 'project' || key === 'recent') change({ mode: key });
                    if (key === 'activity' || key === 'name') change({ sort: key });
                    if (key === 'manual')
                      change({
                        sort: 'manual',
                        order: preferences.order.length
                          ? preferences.order
                          : orderedProjects.map((project) => project.id)
                      });
                    if (key === 'collapse') {
                      change({ collapsed: groupedProjects.map((project) => project.id) });
                      setRecentExpanded([]);
                      setMobileExpanded(
                        Object.fromEntries(groupedProjects.map(({ id }) => [id, false]))
                      );
                    }
                    if (key === 'archive') setShowArchived((value) => !value);
                  }
                }}
              >
                <SidebarIconButton
                  htmlType="button"
                  className="sess-icon-button"
                  aria-label={interfaceCopy('整理项目侧栏')}
                >
                  <ListFilter size={16} />
                </SidebarIconButton>
              </Dropdown>
              <SidebarIconButton
                htmlType="button"
                className="sess-icon-button"
                aria-label={interfaceCopy('新建项目')}
                disabled={catalog.loading || !catalog.available}
                title={
                  !catalog.loading && !catalog.available
                    ? interfaceCopy('项目暂不可用，请重试')
                    : interfaceCopy('新建项目')
                }
                onClick={() => setCreating(true)}
              >
                <Plus size={16} />
              </SidebarIconButton>
            </div>
          </div>
        )}
        {notice?.error ? (
          <StatusNotice
            as="p"
            tone={notice.error ? 'error' : 'info'}
            className="sess-muted sess-project-empty"
            role={notice.error ? 'alert' : 'status'}
          >
            {notice.text}
          </StatusNotice>
        ) : null}
        <div id={projectListId} hidden={!home && preferences.sectionCollapsed}>
          {(home || !preferences.sectionCollapsed) &&
          catalog.loading &&
          !catalog.available &&
          !catalog.projects.length ? (
            <SidebarLoading label={interfaceCopy('正在读取项目…')} />
          ) : null}
          {(home || !preferences.sectionCollapsed) &&
          !catalog.loading &&
          (catalog.error || !catalog.available) ? (
            <LoadFailure
              title={interfaceCopy('项目读取失败')}
              description={
                catalog.error ||
                (catalog.unavailableReason === 'identity_unavailable'
                  ? interfaceCopy('暂时无法验证项目权限，请检查登录状态。')
                  : interfaceCopy('项目暂不可用，请重试。'))
              }
              onRetry={catalog.retry}
            />
          ) : null}
          {pinnedProjects.length && visible.length && preferences.mode === 'project' ? (
            <h3 className="sess-project-subheading">{interfaceCopy('其他项目')}</h3>
          ) : null}
          {visible.map(renderProjectRow)}
          {!home &&
          !emptyCatalog &&
          !catalog.loading &&
          catalog.available &&
          !projects.length &&
          !catalog.error ? (
            <StatusNotice as="p" tone="neutral" className="sess-muted sess-project-empty">
              {interfaceCopy('暂无项目')}
            </StatusNotice>
          ) : null}
          {otherProjects.length > limit ? (
            <SidebarItemButton
              kind="pagination"
              className="sess-text-button sess-history-pagination"
              onClick={() => setLimit((value) => value + 8)}
            >
              {interfaceCopy('显示更多项目')}
            </SidebarItemButton>
          ) : null}
        </div>
        <CreateProjectDialog
          open={creating}
          onClose={() => setCreating(false)}
          onCreated={(project) => {
            setCreating(false);
            if (!beforeNavigate()) return;
            navigate(projectManagementHref(project.id));
            onOpen();
          }}
        />
      </section>
    </>
  );
}

function MenuCheck() {
  return <Check size={14} aria-hidden className="keeco-menu-check" />;
}

/** Authorization failures keep the project visible but honestly close its sessions. */
function isProjectSessionDenied(error: unknown): boolean {
  return (
    (error instanceof ProjectSessionReadError && error.code === 'project_denied') ||
    (error instanceof ApiError && [401, 403, 404].includes(error.status))
  );
}

function ProjectTreeRow({
  home,
  project,
  identity,
  movingSession,
  onDropSession,
  onReorder,
  onMoveUp,
  onMoveDown,
  activeId,
  selected,
  expanded,
  onToggle,
  pinned,
  onPin,
  onOpen,
  beforeNavigate,
  reload
}: {
  home: boolean;
  project: NavigationProject;
  identity: string;
  movingSession: boolean;
  onDropSession: (id: string) => void;
  onReorder: (id: string, after: boolean) => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  activeId?: string | null;
  selected: boolean;
  expanded: boolean;
  onToggle: () => void;
  pinned: boolean;
  onPin: () => void;
  onOpen: () => void;
  beforeNavigate: () => boolean;
  reload: number;
}) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const titleId = useId();
  const activityId = titleId + '-activity';
  const projectActivity = useProjectActivity(project.members.map((member) => member.id));
  const collapsedActivity = expanded ? undefined : projectActivity;
  const [sessions, setSessions] = useState<ProjectSessionEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<ProjectSessionQuery['before']>();
  const [pageFailure, setPageFailure] = useState(false);
  const [denied, setDenied] = useState(false);
  const readGeneration = useRef(0);
  const sessionsLoaded = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [limit, setLimit] = useState(5);
  const [drop, setDrop] = useState<'session' | 'before' | 'after'>();
  const [showSidebarLoading, setShowSidebarLoading] = useState(expanded);
  // The tree children stay mounted through the collapse animation so the grid
  // track can ease 1fr→0fr; unmounting waits for the transition to finish.
  const [childrenMounted, setChildrenMounted] = useState(expanded);
  useEffect(() => {
    if (expanded) setChildrenMounted(true);
  }, [expanded]);
  useEffect(() => {
    if (expanded || !childrenMounted) return;
    const timer = window.setTimeout(() => setChildrenMounted(false), 200);
    return () => window.clearTimeout(timer);
  }, [expanded, childrenMounted]);
  function toggle() {
    // Keep the shared startup notice out of the layout during manual expansion.
    setShowSidebarLoading(false);
    onToggle();
  }
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = row.current;
    if (!element) return;
    const allowed = (detail: SidebarDrag) =>
      detail.identity === identity &&
      (detail.kind === 'project'
        ? detail.id !== project.id
        : project.lifecycle === 'active' && !movingSession);
    const over = (event: Event) => {
      const detail = (event as CustomEvent<SidebarDrag>).detail;
      if (allowed(detail))
        setDrop(detail.kind === 'session' ? 'session' : detail.after ? 'after' : 'before');
    };
    const leave = () => setDrop(undefined);
    const dropped = (event: Event) => {
      const detail = (event as CustomEvent<SidebarDrag>).detail;
      setDrop(undefined);
      if (!allowed(detail)) return;
      if (detail.kind === 'session') onDropSession(detail.id);
      else onReorder(detail.id, detail.after);
    };
    element.addEventListener('keeco-sidebar-dragover', over);
    element.addEventListener('keeco-sidebar-dragleave', leave);
    element.addEventListener('keeco-sidebar-drop', dropped);
    return () => {
      element.removeEventListener('keeco-sidebar-dragover', over);
      element.removeEventListener('keeco-sidebar-dragleave', leave);
      element.removeEventListener('keeco-sidebar-drop', dropped);
    };
  }, [identity, project.id, project.lifecycle, movingSession, onDropSession, onReorder]);
  // A scheduled run can create a project conversation while its cached list is offscreen.
  const missingActiveId =
    expanded &&
    !denied &&
    sessionsLoaded.current &&
    activeId &&
    !sessions.some((session) => session.id === activeId)
      ? activeId
      : undefined;
  useEffect(() => {
    if (missingActiveId) setRetry((value) => value + 1);
  }, [missingActiveId]);
  const projectIds = JSON.stringify(project.members.map((member) => member.id).sort());
  useEffect(() => {
    const generation = ++readGeneration.current;
    setPageFailure(false);
    setDenied(false);
    if (!expanded) return;
    let active = true;
    // Reload bumps (tab focus, project/session events) must not flip visible
    // content: loading stays reserved for the first read, later refreshes run
    // silently and swap data in place (see issue #33). Pagination keeps its
    // own user-initiated loading via loadNextPage.
    const firstRead = !sessionsLoaded.current;
    if (firstRead) setLoading(true);
    setError('');
    void readProjectSessionPage({ projectIds: JSON.parse(projectIds) as string[] })
      .then((result) => {
        if (active) {
          sessionsLoaded.current = true;
          setSessions(result.sessions);
          setNextCursor(result.nextCursor);
        }
      })
      .catch((error) => {
        if (active) {
          if (isProjectSessionDenied(error)) {
            setSessions([]);
            setNextCursor(undefined);
            setDenied(true);
            setError(interfaceCopy('无法查看此项目的会话'));
          } else setError(projectMessage(error));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      if (readGeneration.current === generation) readGeneration.current++;
    };
  }, [projectIds, expanded, reload, retry]);
  async function loadNextPage() {
    if (!nextCursor || loading) return;
    const generation = readGeneration.current;
    setLoading(true);
    setError('');
    setPageFailure(false);
    setDenied(false);
    try {
      const result = await readProjectSessionPage({
        projectIds: JSON.parse(projectIds) as string[],
        before: nextCursor
      });
      if (generation !== readGeneration.current) return;
      setSessions((current) => [
        ...current,
        ...result.sessions.filter((row) => !current.some((existing) => existing.id === row.id))
      ]);
      setNextCursor(result.nextCursor);
      setLimit((value) => value + 10);
    } catch (error) {
      if (generation !== readGeneration.current) return;
      if (isProjectSessionDenied(error)) {
        setSessions([]);
        setNextCursor(undefined);
        setDenied(true);
        setError(interfaceCopy('无法查看此项目的会话'));
      } else {
        setPageFailure(true);
        setError(projectMessage(error));
      }
    } finally {
      if (generation === readGeneration.current) setLoading(false);
    }
  }
  const matching = sessions
    .filter((session) => project.members.some((member) => member.id === session.projectId))
    .filter((session) => session.lifecycle !== 'archived' || session.id === activeId);
  const visible = matching.slice(0, limit);
  const active = matching.find((session) => session.id === activeId);
  if (active && !visible.includes(active)) visible.push(active);
  const showMore = matching.length > limit || (nextCursor && !error);
  const firstReadPending = expanded && loading && !sessionsLoaded.current;
  const showRowLoading = firstReadPending && !showSidebarLoading;
  return (
    <div className="sess-project-tree-item">
      <ProjectActionsMenu
        project={project}
        relatedProjects={project.members}
        pinned={pinned}
        onPin={onPin}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        beforeNavigate={beforeNavigate}
        onOpen={onOpen}
      >
        {(menuTrigger) => (
          <ProjectRowPreview project={project} pinned={pinned} mobile={mobile}>
            <div
              className="sess-project-tree-row"
              ref={row}
              data-project-drop-id={project.id}
              data-selected={selected || undefined}
              data-drop={drop}
              onDragOver={(event) => {
                if (
                  event.dataTransfer.types.includes(SESSION_DRAG_TYPE) &&
                  project.lifecycle === 'active' &&
                  !movingSession
                ) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDrop('session');
                } else if (event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const box = event.currentTarget.getBoundingClientRect();
                  setDrop(event.clientY > box.top + box.height / 2 ? 'after' : 'before');
                }
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                  setDrop(undefined);
              }}
              onDrop={(event) => {
                const sessionId = readDraggedId(event.dataTransfer, SESSION_DRAG_TYPE, identity);
                const projectId = readDraggedId(event.dataTransfer, PROJECT_DRAG_TYPE, identity);
                if (sessionId || projectId) {
                  event.preventDefault();
                  event.stopPropagation();
                }
                setDrop(undefined);
                if (sessionId && project.lifecycle === 'active' && !movingSession)
                  onDropSession(sessionId);
                if (projectId) {
                  const box = event.currentTarget.getBoundingClientRect();
                  onReorder(projectId, event.clientY > box.top + box.height / 2);
                }
              }}
            >
              <SidebarItemButton
                kind="disclosure"
                type="text"
                className="sess-project-tree-name"
                aria-labelledby={titleId}
                aria-describedby={collapsedActivity ? activityId : undefined}
                aria-expanded={expanded}
                onClick={toggle}
                aria-current={selected ? 'page' : undefined}
              >
                <ChevronRight size={13} aria-hidden className="sess-project-tree-chevron" />
                <span className="sess-project-tree-mark" data-loading={showRowLoading || undefined}>
                  <ProjectMark
                    appearance={project.appearance}
                    size={mobile ? 16 : 18}
                    state={expanded ? 'expanded' : 'collapsed'}
                  />
                  {showRowLoading && <StateIcon tone="loading" />}
                </span>
                <span className="sess-project-title" id={titleId}>
                  {project.name}
                </span>
                <ProjectSourceBadges project={project} />
                {pinned && <Pin size={14} aria-hidden />}
                {project.lifecycle === 'archived' ? <small>{interfaceCopy('已归档')}</small> : null}
                {collapsedActivity && (
                  <ActivityIndicator id={activityId} activity={collapsedActivity} />
                )}
                {!mobile && !collapsedActivity && (
                  <ChevronDown className="sess-project-disclosure" size={14} aria-hidden />
                )}
              </SidebarItemButton>
              <BrowserActivityIndicator projectIds={project.members.map((member) => member.id)} />
              <div className="sess-project-hover-actions">
                {project.lifecycle === 'active' ? (
                  <SidebarLink
                    kind="icon"
                    className="sess-icon-button"
                    to={projectHref(project.id) + '&compose=1'}
                    aria-label={interfaceCopy('在 {{v0}} 中新建会话', { v0: project.name })}
                    onClick={onOpen}
                  >
                    <SquarePen size={14} />
                  </SidebarLink>
                ) : null}
                {(!mobile || pinned) && menuTrigger}
              </div>
              {showRowLoading && (
                <span className="sess-sr-only" role="status">
                  {interfaceCopy('读取会话…')}
                </span>
              )}
            </div>
          </ProjectRowPreview>
        )}
      </ProjectActionsMenu>
      {expanded && error ? (
        <LoadFailure
          title={interfaceCopy('{{v0}} 的会话', { v0: project.name })}
          description={error}
          onRetry={
            denied ? undefined : pageFailure ? loadNextPage : () => setRetry((value) => value + 1)
          }
          isFetching={loading}
        />
      ) : null}
      {firstReadPending && showSidebarLoading ? (
        <SidebarLoading label={interfaceCopy('读取会话…')} />
      ) : null}
      {childrenMounted && (visible.length > 0 || showMore) ? (
        <div className="sess-project-children" data-open={expanded || undefined}>
          <div className="sess-project-children-clip" inert={!expanded || undefined}>
            {visible.map((session) => (
              <SessionProjectMenu key={session.id} session={session}>
                <BrowserActivityRow sessionId={session.id}>
                  <SidebarLink
                    nested
                    draggable={false}
                    className="sess-history-entry"
                    to={'/session/' + encodeURIComponent(session.id)}
                    onClick={onOpen}
                    aria-current={session.id === activeId ? 'page' : undefined}
                    title={sessionTitle(session)}
                  >
                    <NativeAgentBadge
                      iconOnly
                      fallback={session.scheduledTask ? 'automation' : 'keeco'}
                      source={session.externalAgent}
                    />
                    <SessionHistoryLabel session={session} />
                    <SessionActivityIndicator sessionId={session.id} />
                  </SidebarLink>
                </BrowserActivityRow>
              </SessionProjectMenu>
            ))}
            {showMore ? (
              <SidebarItemButton
                kind="pagination"
                className="sess-text-button sess-history-pagination"
                disabled={loading}
                onClick={() =>
                  matching.length > limit ? setLimit((value) => value + 10) : void loadNextPage()
                }
              >
                {interfaceCopy(loading ? '正在读取会话…' : '显示更多会话')}
              </SidebarItemButton>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ProjectRowPreview({
  project,
  pinned,
  mobile,
  children
}: {
  project: NavigationProject;
  pinned: boolean;
  mobile: boolean;
  children: ReactElement;
}) {
  const { user } = useAuth();
  if (mobile) return children;

  const path = project.localFolder?.path || project.externalAgent?.projectPath;
  const device =
    project.localFolder && isLocalOwner(user)
      ? user.deviceName || interfaceCopy('本机')
      : undefined;
  return (
    <Popover
      trigger={['hover', 'focus']}
      placement="rightTop"
      mouseEnterDelay={0.4}
      mouseLeaveDelay={0.18}
      arrow={false}
      destroyOnHidden
      classNames={{
        root: 'sess-project-preview-overlay',
        container: 'sess-project-preview-surface'
      }}
      content={
        <div className="sess-project-preview">
          <div className="sess-project-preview-heading">
            <ProjectMark appearance={project.appearance} size={16} state="collapsed" />
            <strong title={project.name}>{project.name}</strong>
            <ProjectSourceBadges project={project} inPreview />
            {pinned && (
              <Pin
                className="sess-project-preview-pin"
                size={14}
                aria-label={interfaceCopy('已置顶')}
              />
            )}
          </div>
          <div className="sess-project-preview-summary">
            {device && (
              <span>
                <Monitor size={14} aria-hidden />
                {device}
              </span>
            )}
            <span>
              <MessageSquare size={14} aria-hidden />
              {interfaceCopy('{{v0}} 个会话', {
                v0: new Intl.NumberFormat(interfaceLocale()).format(project.sessionCount)
              })}
            </span>
            {project.lifecycle === 'archived' && <span>{interfaceCopy('已归档')}</span>}
          </div>
          {path && (
            <div className="sess-project-preview-path">
              <Folder size={14} aria-hidden />
              <span>{path}</span>
            </div>
          )}
        </div>
      }
    >
      {children}
    </Popover>
  );
}

function ProjectSourceBadges({
  project,
  inPreview = false
}: {
  project: NavigationProject;
  inPreview?: boolean;
}) {
  useInterfaceLanguage();
  const sources = new Map(
    project.members.flatMap((member) =>
      member.externalAgent ? [[member.externalAgent.provider, member.externalAgent] as const] : []
    )
  );
  if (!sources.size) return null;
  const badges = [...sources].map(([provider, source]) => (
    <NativeAgentBadge key={provider} iconOnly source={source} />
  ));
  if (!inPreview) return badges;
  return (
    <span
      className="sess-project-preview-sources"
      role="group"
      aria-label={interfaceCopy('来源：{{v0}}', {
        v0: [...sources.keys()].map((provider) => externalAgentNames[provider]).join(' · ')
      })}
    >
      {badges}
    </span>
  );
}
