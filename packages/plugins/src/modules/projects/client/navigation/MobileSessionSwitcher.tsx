import {
  useSessionNavigationHost,
  type SessionNavigationLayout
} from '@keeco/shared/pluginUI/sessionNavigation';
import type { SessionSummary } from '@keeco/shared/pluginUI/sessionHistory';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  createContext,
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
import type {
  PeerSessionDirectoryGroup,
  PeerSessionProject,
  ProjectSessionQuery,
  ProjectView
} from '@keeco/contracts';
import {
  WORKSPACE_SEARCH_PAGE_SIZE,
  type WorkspaceSearchResponse
} from '@keeco/contracts/workspace-search';
import { Button, ContentState, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { projectManagementHref } from '../projectApi';
import { apiCommand } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ProjectMark } from '../session/ProjectAppearance';
import {
  projectNavigationGroups,
  type NavigationProject
} from '../session/projectNavigationGroups';
import {
  projectNavigationKey,
  readProjectNavigation
} from '../session/projectNavigationPreferences';
import { readProjectSessionPage } from '../session/projectSessionQueries';
import { peerHomePath } from '@keeco/shared/menu/homeDevice';
import { sessionTitle } from '@keeco/shared/sessionTitle';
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
  mobileSessionTitle: (session: SessionSummary) => string,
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

function guardLink(event: MouseEvent<HTMLAnchorElement>, layout: SessionNavigationLayout) {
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
  const host = useSessionNavigationHost();
  const list = host.useSelection();
  const { pathname } = useLocation();
  const href = '/session/' + encodeURIComponent(session.id);
  const activity = host.useActivity(session.id, session.liveRun);
  const title = sessionTitle(session);
  const excerpt = host.excerpt(session.excerpt);
  return (
    <host.MobileSessionRow id={session.id}>
      <SwitchLink
        href={href}
        current={pathname === href}
        title={title}
        subtitle={(excerpt !== title && excerpt) || session.location}
        location={session.location}
        activity={activity}
        supplemental={session.supplemental}
        inert={list?.selecting && !list.byId.has(session.id)}
        state={
          resolveProject
            ? { mobileSwitchSession: true }
            : {
                sessionReturnTo: session.projectId ? projectManagementHref(session.projectId) : '/'
              }
        }
      />
    </host.MobileSessionRow>
  );
}

function SwitchLink({
  href,
  current,
  title,
  subtitle,
  location,
  activity,
  readOnly,
  supplemental,
  inert,
  state
}: MobileSwitchTarget & {
  current: boolean;
  location?: string | undefined;
  activity?: 'running' | 'waiting' | 'queued' | null | undefined;
  readOnly?: boolean;
  supplemental?: boolean | undefined;
  inert?: boolean | undefined;
}) {
  const layout = useSessionNavigationHost().useLayout()!;
  const link = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const element = link.current;
    const tree = element?.closest('.mobile-switch-tree');
    if (!current || !layout.historyOpen || !tree || !element) return;
    const bounds = tree.getBoundingClientRect();
    const row = element.getBoundingClientRect();
    if (row.top < bounds.top || row.bottom > bounds.bottom)
      tree.scrollTop += row.top - bounds.top - (bounds.height - row.height) / 2;
  }, [current, layout.historyOpen, supplemental]);
  return (
    <Link
      ref={current ? link : undefined}
      className="mobile-switch-session"
      inert={inert}
      to={href}
      state={state}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => guardLink(event, layout)}
    >
      <span>{title}</span>
      {subtitle && <small title={location}>{subtitle}</small>}
      {readOnly && <small>{copy('只读')}</small>}
      {activity && (
        <small data-activity={activity}>{productStatusPresentation('task', activity).label}</small>
      )}
      {current && <Check size={17} strokeWidth={1.8} aria-hidden />}
    </Link>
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
  const host = useSessionNavigationHost();
  const layout = host.useLayout()!;
  const list = host.useSelection();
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
  const ordered = host.pinnedFirst([...rows.values()], list ? [...list.pinned] : []);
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

function ProjectGlyph({ project }: { project?: PeerSessionProject | undefined }) {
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
  const host = useSessionNavigationHost();
  const layout = host.useLayout()!;
  const list = host.useSelection();
  return (
    <SwitchSection
      name={name}
      project={project}
      href={project && projectManagementHref(project.id)}
      initiallyOpen={initiallyOpen}
      current={current}
      count={Math.max(project?.sessionCount ?? 0, rows.length)}
      hasMore={!project && layout.recentHistory?.home?.hasMore}
      selecting={list?.selecting}
    >
      {project &&
      !list?.selecting &&
      (rows.length < project.sessionCount || rows[0]?.supplemental) ? (
        <ProjectSessions project={project} known={rows} identity={identity} />
      ) : (
        rows.map((row) => <SessionLink key={row.id} session={row} />)
      )}
    </SwitchSection>
  );
}

function SwitchSection({
  name,
  project,
  href,
  initiallyOpen,
  current,
  count,
  hasMore,
  selecting,
  children
}: {
  name: string;
  project?: PeerSessionProject | undefined;
  href?: string | undefined;
  initiallyOpen: boolean;
  current?: boolean;
  count: number;
  hasMore?: boolean | undefined;
  selecting?: boolean | undefined;
  children: ReactNode;
}) {
  const layout = useSessionNavigationHost().useLayout()!;
  const [expanded, setExpanded] = useState<boolean>();
  const open = selecting ? count > 0 : (expanded ?? initiallyOpen);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="mobile-switch-group">
      <div className="mobile-switch-heading" inert={selecting}>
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
            {count}
            {hasMore && '+'}
          </small>
        </Button>
        {href && (
          <Link
            to={href}
            aria-label={copy('打开项目') + ' · ' + name}
            aria-current={current ? 'page' : undefined}
            onClick={(event) => guardLink(event, layout)}
          >
            <ArrowUpRight size={18} strokeWidth={1.8} aria-hidden />
          </Link>
        )}
      </div>
      <div className="mobile-switch-children" id={id} hidden={!open}>
        {open && (count ? children : <ContentState title={copy('还没有项目会话')} />)}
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
  const host = useSessionNavigationHost();
  const layout = host.useLayout()!;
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

function SwitchPrevious({ target }: { target: MobileSwitchTarget }) {
  const layout = useSessionNavigationHost().useLayout()!;
  return (
    <Link
      className="mobile-switch-previous"
      to={target.href}
      state={target.state}
      onClick={(event) => guardLink(event, layout)}
    >
      <Undo2 size={20} strokeWidth={1.8} aria-hidden />
      <span>
        <strong>{target.title}</strong>
        {target.subtitle && <small>{target.subtitle}</small>}
      </span>
      <span>{copy('切回')}</span>
    </Link>
  );
}

const DeviceSwitch = createContext({ query: '', deviceId: '', previousHref: '' });

type DeviceRow = PeerSessionDirectoryGroup['sessions'][number] & {
  href: string;
  active: boolean;
  readOnly: boolean;
};

export function MobileDeviceDirectory({
  projects,
  rows
}: {
  projects: PeerSessionProject[];
  rows: DeviceRow[];
}) {
  const { query, deviceId, previousHref } = useContext(DeviceSwitch);
  const state = { sessionReturnTo: peerHomePath(deviceId) };
  // Only the current directory can confirm the previous pairing and grant.
  const previous =
    !query &&
    rows.find((row) => row.href === previousHref && !row.active && row.lifecycle !== 'tombstoned');
  const term = query.toLocaleLowerCase();
  const matches = (value?: string) => value?.toLocaleLowerCase().includes(term);
  const groups = new Map<
    string,
    { name: string; project?: PeerSessionProject; rows: DeviceRow[] }
  >();
  for (const project of projects) {
    if (!term || matches(project.name))
      groups.set(project.id, { name: project.name, project, rows: [] });
  }
  const unassigned: DeviceRow[] = [];
  const scheduled: DeviceRow[] = [];
  for (const row of rows) {
    if (row.lifecycle === 'tombstoned') continue;
    const { project } = row;
    if (
      term &&
      !matches(sessionTitle(row)) &&
      !matches(project?.name) &&
      !matches(row.scheduledTaskName)
    )
      continue;
    if (project) {
      const group = groups.get(project.id);
      if (group) group.rows.push(row);
      else groups.set(project.id, { name: project.name, project, rows: [row] });
    } else if (row.scheduledTask) scheduled.push(row);
    else unassigned.push(row);
  }
  if (scheduled.length)
    groups.set('scheduled', { name: copy('定时任务运行记录'), rows: scheduled });
  if (unassigned.length) groups.set('unassigned', { name: copy('未归入项目'), rows: unassigned });
  if (!groups.size)
    return term && (rows.length || projects.length) ? (
      <ContentState title={copy('没有匹配结果')} />
    ) : null;
  return (
    <>
      {previous && (
        <SwitchPrevious
          target={{
            href: previous.href,
            title: sessionTitle(previous),
            subtitle: previous.project?.name ?? copy('未归入项目'),
            state
          }}
        />
      )}
      {Array.from(groups, ([key, group], index) => (
        <SwitchSection
          key={key + ':' + term}
          name={group.name}
          project={group.project}
          count={group.rows.length}
          initiallyOpen={
            !!term ||
            index === 0 ||
            (index === 1 && !!group.project) ||
            group.rows.some((row) => row.active)
          }
        >
          {group.rows.map((row) => (
            <SwitchLink
              key={row.href}
              href={row.href}
              current={row.active}
              readOnly={row.readOnly}
              title={sessionTitle(row)}
              activity={row.liveRun?.status}
              state={state}
            />
          ))}
        </SwitchSection>
      ))}
    </>
  );
}

export function MobileSessionSwitcher({
  deviceId = '',
  previous,
  activeProjectId,
  activeSession,
  footer
}: {
  deviceId?: string;
  previous?: MobileSwitchTarget | undefined;
  activeProjectId?: string | null | undefined;
  activeSession?: SessionSummary | undefined;
  footer?: ReactNode;
}) {
  const host = useSessionNavigationHost();
  const layout = host.useLayout()!;
  const list = host.useSelection();
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const { pathname, search } = useLocation();
  const [value, setValue] = useState('');
  const history = deviceId ? undefined : layout.recentHistory;
  const [visits, setVisits] = useState<string[]>([]);
  const currentHref = pathname + search;
  useEffect(() => {
    if (deviceId && pathname.startsWith('/session/'))
      setVisits((old) => [currentHref, ...old.filter((href) => href !== currentHref).slice(0, 1)]);
  }, [deviceId, pathname, currentHref]);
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
        host.title,
        catalog?.projects ?? [],
        host.pinnedFirst(history?.sessions ?? [], list ? [...list.pinned] : []),
        pinned,
        current,
        extra
      ),
    [host, catalog?.projects, history?.sessions, list?.pinned, pinned, current, extra, language]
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
        {previous && !query && <SwitchPrevious target={previous} />}
      </div>
      <nav
        className="mobile-switch-tree"
        aria-label={copy('会话历史')}
        key={identity + ':' + pathname + search}
      >
        <LoadFailureScope>
          {deviceId ? (
            <DeviceSwitch
              value={{
                query,
                deviceId,
                previousHref: visits.find((href) => href !== currentHref) ?? ''
              }}
            >
              {layout.mobileDeviceHistory}
            </DeviceSwitch>
          ) : (
            <>
              {catalog?.error && (
                <LoadFailure
                  title={copy('项目读取失败')}
                  description={catalog.error}
                  onRetry={catalog.retry}
                  isFetching={catalog.loading}
                />
              )}
              {history?.error && home && !query && (
                <LoadFailure
                  title={history.error}
                  onRetry={home.retry}
                  isFetching={history.loading}
                />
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
            </>
          )}
        </LoadFailureScope>
      </nav>
      {footer}
    </div>
  );
}
