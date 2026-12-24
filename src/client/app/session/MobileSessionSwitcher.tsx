import { useInfiniteQuery } from '@tanstack/react-query';
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode
} from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  MessagesSquare,
  Undo2,
  X
} from 'lucide-react';
import type { ProjectSessionQuery, ProjectView } from '@keeco/contracts';
import {
  WORKSPACE_SEARCH_PAGE_SIZE,
  type WorkspaceSearchResponse
} from '@keeco/contracts/workspace-search';
import { Button, ContentState, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { apiCommand } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';
import { homeExcerpt } from '../desktop/homeOverviewData';
import { mobilePinnedFirst, MobileSessionListContext, MobileSessionRow } from './MobileSessionList';
import { ProjectMark } from './ProjectAppearance';
import { projectNavigationGroups, type NavigationProject } from './projectNavigationGroups';
import { projectNavigationKey, readProjectNavigation } from './projectNavigationPreferences';
import { readProjectSessionPage } from './projectSessionQueries';
import {
  liveSessionActivity,
  useSessionActivities,
  useWaitingSessions
} from './SessionActivityIndicator';
import { useSharedSessionLayout, type SessionLayoutContext } from './SessionLayoutContext';
import { sessionTitle } from './sessionTitle';
import type { SessionSummary } from './types';
import './MobileSessionSwitcher.css';

export interface MobileSwitchTarget {
  href: string;
  title: string;
  subtitle?: string | undefined;
  state?: unknown;
}

type SwitchSession = Pick<SessionSummary, 'id' | 'title' | 'projectId' | 'liveRun'> & {
  supplemental?: boolean;
  location?: string | undefined;
  excerpt?: string | undefined;
};
type Group = {
  key: string;
  name: string;
  project?: NavigationProject;
  rows: SwitchSession[];
};

function directory(
  projects: ProjectView[],
  sessions: readonly SessionSummary[],
  pinned: string[],
  currentProject: string | null,
  extra?: SessionSummary
) {
  const byMember = new Map<string, Group>();
  const groups = projectNavigationGroups(projects).map((project) => {
    const group: Group = { key: project.id, name: project.name, project, rows: [] };
    for (const member of project.members) byMember.set(member.id, group);
    return group;
  });
  const ordered = new Set<Group>();
  for (const id of pinned) {
    const group = byMember.get(id);
    if (group?.project?.lifecycle === 'active') ordered.add(group);
  }
  const unassigned: Group = { key: 'unassigned', name: copy('未归入项目'), rows: [] };
  const scheduled: Group = { key: 'scheduled', name: copy('定时任务运行记录'), rows: [] };
  const unknown: Group = { key: 'unknown', name: copy('项目会话'), rows: [] };
  for (const session of extra ? [...sessions, extra] : sessions) {
    if (session.lifecycle === 'tombstoned') continue;
    const group = session.projectId
      ? (byMember.get(session.projectId) ?? unknown)
      : session.scheduledTask
        ? scheduled
        : unassigned;
    const row = { ...session, title: mobileSessionTitle(session) };
    if (session === extra) group.rows.unshift({ ...row, supplemental: true });
    else group.rows.push(row);
    if (group.project) ordered.add(group);
  }
  for (const group of groups) {
    if (
      group.project?.lifecycle === 'active' ||
      group.project?.members.some((m) => m.id === currentProject)
    )
      ordered.add(group);
  }
  for (const group of [unknown, scheduled, unassigned]) {
    if (group.rows.length) ordered.add(group);
  }
  return [...ordered];
}

function guardLink(event: MouseEvent<HTMLAnchorElement>, layout: SessionLayoutContext) {
  if (event.currentTarget.getAttribute('aria-current') === 'page') {
    event.preventDefault();
    layout.toggleHistory();
  } else if (layout.beforeNavigate?.() === false) event.preventDefault();
}

function SessionLink({
  session,
  resolveProject = false
}: {
  session: SwitchSession;
  resolveProject?: boolean;
}) {
  const layout = useSharedSessionLayout()!;
  const list = useContext(MobileSessionListContext);
  const { pathname } = useLocation();
  const href = '/session/' + encodeURIComponent(session.id);
  const current = pathname === href;
  const link = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const element = link.current;
    const tree = element?.closest('.mobile-switch-tree');
    if (!current || !layout.historyOpen || !tree || !element) return;
    const bounds = tree.getBoundingClientRect();
    const row = element.getBoundingClientRect();
    if (row.top < bounds.top || row.bottom > bounds.bottom)
      tree.scrollTop += row.top - bounds.top - (bounds.height - row.height) / 2;
  }, [current, layout.historyOpen, session.supplemental]);
  const waiting = useWaitingSessions();
  const activity =
    useSessionActivities().get(session.id)?.activity ??
    (waiting === undefined ? liveSessionActivity(session.liveRun) : null);
  // A search hit carries the project it lives in and, for a content match, the
  // matching message; the drawer must show why the session matched.
  const excerpt = homeExcerpt(session.excerpt);
  const detail = (excerpt !== sessionTitle(session) && excerpt) || session.location;
  return (
    <MobileSessionRow id={session.id}>
      <Link
        ref={current ? link : undefined}
        className="mobile-switch-session"
        inert={list?.selecting && !list.byId.has(session.id)}
        to={href}
        state={
          resolveProject
            ? { mobileSwitchSession: true }
            : {
                sessionReturnTo: session.projectId ? projectManagementHref(session.projectId) : '/'
              }
        }
        aria-current={current ? 'page' : undefined}
        onClick={(event) => guardLink(event, layout)}
      >
        <span>{sessionTitle(session)}</span>
        {detail && <small title={session.location}>{detail}</small>}
        {activity && (
          <small data-activity={activity}>
            {productStatusPresentation('task', activity).label}
          </small>
        )}
        {current && <Check size={17} strokeWidth={1.8} aria-hidden />}
      </Link>
    </MobileSessionRow>
  );
}

function ProjectSessions({
  project,
  known,
  identity
}: {
  project: NavigationProject;
  known: SwitchSession[];
  identity: string;
}) {
  const projectIds = project.members.map((member) => member.id);
  const layout = useSharedSessionLayout()!;
  const list = useContext(MobileSessionListContext);
  const query = useInfiniteQuery({
    queryKey: [
      'mobile-switch-project',
      identity,
      projectIds,
      layout.recentHistory?.home?.catalog?.revision
    ],
    initialPageParam: undefined as ProjectSessionQuery['before'],
    queryFn: ({ pageParam }) => readProjectSessionPage({ projectIds, before: pageParam }),
    getNextPageParam: (page) => page.nextCursor,
    enabled: layout.historyOpen,
    gcTime: 0,
    retry: false
  });
  const rows = new Map<string, SwitchSession>();
  if (canRetainQueryData(query.error)) {
    const recent = new Map(known.filter((row) => !row.supplemental).map((row) => [row.id, row]));
    // A project page can be shorter than the history already visible in this drawer.
    if (!query.data || query.hasNextPage) for (const row of recent.values()) rows.set(row.id, row);
    for (const page of query.data?.pages ?? []) {
      for (const row of page.sessions) {
        if (projectIds.includes(row.projectId) && row.lifecycle !== 'tombstoned')
          rows.set(row.id, recent.get(row.id) ?? row);
      }
    }
  }
  const extra = known.find((row) => row.supplemental);
  const ordered = mobilePinnedFirst([...rows.values()], list ? [...list.pinned] : []);
  const prepend =
    extra &&
    canRetainQueryData(query.error) &&
    (!query.data || query.hasNextPage || rows.has(extra.id)) &&
    !query.data?.pages[0]?.sessions.some((row) => row.id === extra.id);
  return (
    <>
      {(prepend ? [extra, ...ordered.filter((row) => row.id !== extra.id)] : ordered).map((row) => (
        <SessionLink key={row.id} session={row} />
      ))}
      {!rows.size && !prepend && !query.hasNextPage && !query.isError && (
        <ContentState
          busy={query.isPending}
          loadingSize={20}
          title={copy(query.isPending ? '正在读取会话…' : '还没有项目会话')}
        />
      )}
      {query.isError ? (
        <LoadFailure
          title={copy('无法查看此项目的会话')}
          onRetry={() =>
            query.isFetchNextPageError && canRetainQueryData(query.error)
              ? query.fetchNextPage()
              : query.refetch()
          }
          isFetching={query.isFetching}
        />
      ) : (
        query.hasNextPage && (
          <Button
            type="text"
            block
            loading={query.isFetching}
            onClick={() => void query.fetchNextPage()}
          >
            {copy('显示更多会话')}
          </Button>
        )
      )}
    </>
  );
}

function ProjectGlyph({ project }: { project?: NavigationProject | undefined }) {
  const mark = project?.appearance;
  if (!project) return <MessagesSquare size={20} strokeWidth={1.8} aria-hidden />;
  if (
    mark &&
    !(mark.kind === 'icon' && mark.value === 'folder' && mark.color === 'default' && !mark.filled)
  )
    return <ProjectMark appearance={mark} size={20} />;
  return <Folder size={20} strokeWidth={1.8} aria-hidden />;
}

function SwitchGroup({
  group,
  initiallyOpen,
  current,
  identity
}: {
  group: Group;
  initiallyOpen: boolean;
  current: boolean;
  identity: string;
}) {
  const { project, name, rows } = group;
  const layout = useSharedSessionLayout()!;
  const list = useContext(MobileSessionListContext);
  const [expanded, setExpanded] = useState<boolean>();
  const open = list?.selecting ? rows.length > 0 : (expanded ?? initiallyOpen);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="mobile-switch-group">
      <div className="mobile-switch-heading" inert={list?.selecting}>
        <Button
          type="text"
          aria-label={name}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setExpanded(!open)}
        >
          <Chevron size={16} strokeWidth={1.8} aria-hidden />
          <ProjectGlyph project={project} />
          <span>{name}</span>
          <small>
            {project?.sessionCount ?? rows.length}
            {!project && layout.recentHistory?.home?.hasMore && '+'}
          </small>
        </Button>
        {project && (
          <Link
            to={projectManagementHref(project.id)}
            aria-label={copy('打开项目') + ' · ' + name}
            aria-current={current ? 'page' : undefined}
            onClick={(event) => guardLink(event, layout)}
          >
            <ArrowUpRight size={18} strokeWidth={1.8} aria-hidden />
          </Link>
        )}
      </div>
      <div className="mobile-switch-children" id={id} hidden={!open}>
        {open &&
          (project &&
          !list?.selecting &&
          (rows.length < project.sessionCount || rows[0]?.supplemental) ? (
            <ProjectSessions project={project} known={rows} identity={identity} />
          ) : rows.length ? (
            rows.map((row) => <SessionLink key={row.id} session={row} />)
          ) : (
            <ContentState title={copy('还没有项目会话')} />
          ))}
      </div>
    </section>
  );
}

function SearchResults({
  query,
  identity,
  groups
}: {
  query: string;
  identity: string;
  groups: Group[];
}) {
  const layout = useSharedSessionLayout()!;
  const language = useInterfaceLanguage();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 220);
    return () => clearTimeout(timer);
  }, []);
  const result = useInfiniteQuery({
    queryKey: ['mobile-switch-search', identity, language, query],
    enabled: ready && layout.historyOpen,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      apiCommand<WorkspaceSearchResponse>(
        '/api/v1/search/query',
        {
          query,
          category: 'sessions',
          offset: pageParam,
          language: language.startsWith('en') ? 'en' : 'zh'
        },
        { signal }
      ),
    getNextPageParam: (page, _, offset) =>
      page.hasMore ? offset + WORKSPACE_SEARCH_PAGE_SIZE : undefined,
    gcTime: 0,
    retry: false
  });
  const term = query.toLocaleLowerCase();
  const projects = groups.filter((g) =>
    g.project?.members.some((member) => member.name.toLocaleLowerCase().includes(term))
  );
  const known = new Map(groups.flatMap((g) => g.rows.map((row) => [row.id, row] as const)));
  const sessions = new Map<string, SwitchSession>();
  const pages = result.data?.pages ?? [];
  const unavailable = pages.some((page) => page.unavailable.includes('sessions'));
  for (const page of !unavailable && canRetainQueryData(result.error) ? pages : []) {
    for (const row of page.items) {
      if (row.category === 'sessions') sessions.set(row.id, known.get(row.id) ?? row);
    }
  }
  return (
    <>
      {projects.map(({ project, name, key }) => (
        <Link
          key={key}
          className="mobile-switch-result"
          to={projectManagementHref(key)}
          onClick={(event) => guardLink(event, layout)}
        >
          <ProjectGlyph project={project} />
          <span>{name}</span>
          <ArrowUpRight size={18} aria-hidden />
        </Link>
      ))}
      {[...sessions.values()].map((row) => (
        <SessionLink key={row.id} session={row} resolveProject={!known.has(row.id)} />
      ))}
      {result.isError || unavailable ? (
        <LoadFailure
          title={copy('搜索暂时不可用。')}
          onRetry={() =>
            result.isFetchNextPageError && canRetainQueryData(result.error)
              ? result.fetchNextPage()
              : result.refetch()
          }
          isFetching={result.isFetching}
        />
      ) : result.hasNextPage ? (
        <Button
          type="text"
          block
          loading={result.isFetching}
          onClick={() => void result.fetchNextPage()}
        >
          {copy('加载更多结果')}
        </Button>
      ) : (
        !projects.length &&
        !sessions.size && (
          <ContentState
            busy={result.isPending}
            loadingSize={20}
            title={copy(result.isPending ? '正在搜索…' : '没有匹配结果')}
          />
        )
      )}
    </>
  );
}

export function MobileSessionSwitcher({
  previous,
  activeProjectId,
  activeSession,
  footer
}: {
  previous?: MobileSwitchTarget | undefined;
  activeProjectId?: string | null | undefined;
  activeSession?: SessionSummary | undefined;
  footer?: ReactNode;
}) {
  const layout = useSharedSessionLayout()!;
  const list = useContext(MobileSessionListContext);
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const { pathname, search } = useLocation();
  const [value, setValue] = useState('');
  const history = layout.recentHistory;
  const home = history?.home;
  const catalog = home?.catalog;
  const preferenceKey = projectNavigationKey(user);
  const identity = authSubjectId(user) + ':' + preferenceKey;
  // Selection operates on the full history, including rows in collapsed groups.
  const query = list?.selecting ? '' : value.trim();
  useEffect(() => {
    setValue('');
  }, [layout.historyOpen, identity]);
  const active = pathname.startsWith('/session/') ? pathname.split('/')[2] : undefined;
  const extra =
    !list?.selecting &&
    activeSession &&
    activeSession.id === active &&
    !history?.sessions.some((row) => row.id === active)
      ? activeSession
      : undefined;
  const params = new URLSearchParams(search);
  const project = params.get('project');
  const current = activeProjectId ?? extra?.projectId ?? project;
  const pinned = useMemo(
    () => readProjectNavigation(preferenceKey).pinned,
    [preferenceKey, layout.historyOpen, catalog?.revision]
  );
  const groups = useMemo(
    () =>
      directory(
        catalog?.projects ?? [],
        mobilePinnedFirst(history?.sessions ?? [], list ? [...list.pinned] : []),
        pinned,
        current,
        extra
      ),
    [catalog?.projects, history?.sessions, list?.pinned, pinned, current, extra, language]
  );
  const busy = history?.loading || catalog?.loading;
  return (
    <div className="mobile-session-switcher">
      {list?.selecting ? (
        list.header
      ) : (
        <header className="mobile-switch-title">
          <h2>{copy('项目与会话')}</h2>
          <IconButton
            label={copy('收起导航')}
            aria-controls={layout.historyPanelId}
            icon={<X size={18} strokeWidth={1.8} aria-hidden />}
            onClick={layout.toggleHistory}
          />
        </header>
      )}
      <div className="mobile-switch-controls" inert={list?.selecting}>
        <UnifiedSearchInput
          key={identity}
          type="search"
          presentation="mobile"
          placeholder={copy('搜索项目或会话')}
          value={value}
          maxLength={120}
          onChange={setValue}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && value) {
              event.stopPropagation();
              setValue('');
            }
          }}
        />
        {previous && !query && (
          <Link
            className="mobile-switch-previous"
            to={previous.href}
            state={previous.state}
            onClick={(event) => guardLink(event, layout)}
          >
            <Undo2 size={20} strokeWidth={1.8} aria-hidden />
            <span>
              <strong>{previous.title}</strong>
              {previous.subtitle && <small>{previous.subtitle}</small>}
            </span>
            <span>{copy('切回')}</span>
          </Link>
        )}
      </div>
      <nav
        className="mobile-switch-tree"
        aria-label={copy('会话历史')}
        key={identity + ':' + pathname + search}
      >
        <LoadFailureScope>
          {catalog?.error && (
            <LoadFailure
              title={copy('项目读取失败')}
              description={catalog.error}
              onRetry={catalog.retry}
              isFetching={catalog.loading}
            />
          )}
          {history?.error && home && !query && (
            <LoadFailure title={history.error} onRetry={home.retry} isFetching={history.loading} />
          )}
          {query ? (
            <SearchResults key={query} query={query} identity={identity} groups={groups} />
          ) : (
            <>
              {groups.map((group, index) => (
                <SwitchGroup
                  key={group.key}
                  group={group}
                  current={
                    pathname === '/projects' &&
                    group.key === project &&
                    (params.get('tab') ?? 'sessions') === 'sessions'
                  }
                  initiallyOpen={
                    index === 0 ||
                    (index === 1 && !!group.project) ||
                    group.rows.some((row) => row.id === active) ||
                    !!group.project?.members.some((member) => member.id === current)
                  }
                  identity={identity}
                />
              ))}
              {!groups.length && !history?.error && !catalog?.error && (
                <ContentState
                  busy={busy}
                  loadingSize={20}
                  title={copy(busy ? '正在读取会话…' : '暂无项目与会话')}
                />
              )}
              {home?.hasMore && home.loadMore && (
                <Button block type="text" loading={history?.loading} onClick={home.loadMore}>
                  {copy(home.moreFailed ? '重新读取较早的会话' : '更多会话')}
                </Button>
              )}
            </>
          )}
        </LoadFailureScope>
      </nav>
      {footer}
    </div>
  );
}
