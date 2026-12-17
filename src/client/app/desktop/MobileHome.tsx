import { Button, ContentState, ListItemButton, LoadingLogo } from '@keeco/components/basic';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { GuestLoginButton } from '@keeco/components/advanced/auth/GuestAccess';
import {
  MobileComposerDraftTarget,
  MobileHomeComposerContext
} from '@keeco/components/mobile/MobileHomeComposerContext';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { MobileWordmark } from '@keeco/components/mobile/MobileWordmark';
import { projectHref, projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import nextIcon from '@keeco/shared/assets/mobile/chevronRight.svg';
import {
  liveSessionActivity,
  useSessionActivities,
  useWaitingSessions
} from '../session/SessionActivityIndicator';
import { MobileRecentSessionRow } from '../session/MobileRecentSessionRow';
import { mobileSessionTitle } from './mobileSessionTitle';
import { MobileSessionListContext, useMobileSessionList } from '../session/MobileSessionList';
import { MobileHistoryMore } from '../session/MobileHistoryMore';
import { historyDateGroups } from '../session/SessionHistoryGroups';
import { SessionDirectory, type DirectoryProject } from '../session/SessionDirectory';
import { ArrowUpRight, BookOpen, CheckCheck, Folder, Layers, Pin } from 'lucide-react';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useSharedSessionLayout, type SessionLayoutContext } from '../session/SessionLayoutContext';
import type { SessionComposerSurface } from '../session/SessionComposerAdapter';
import {
  projectNavigationKey,
  readProjectNavigation
} from '../session/projectNavigationPreferences';
import {
  projectNavigationGroups,
  type NavigationProject
} from '../session/projectNavigationGroups';
import { homeDeviceParams } from './isDesktopHome';
import { MobileHomeActions } from './MobileHomeActions';
import { MobileHomeDevices } from './MobileHomeDevices';
import { MobileDeviceSessions } from './MobileDeviceSessions';
import { MobileProjectProgress, useProjectTodos } from '../session/MobileProjectProgress';
import './MobileHome.css';

export function MobileHome({
  surface,
  composer,
  active,
  pending,
  welcome,
  todos
}: {
  surface: SessionComposerSurface;
  composer: ReactNode;
  active: boolean;
  pending: ReactNode;
  welcome: ReactNode;
  todos: ReactNode;
}) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const layout = useSharedSessionLayout();
  const reportDraft = layout?.reportHomeDraft;
  const hasDraft = Boolean(surface.value || surface.attachmentNames.length);
  useEffect(() => {
    reportDraft?.(hasDraft);
    return () => reportDraft?.(false);
  }, [hasDraft, reportDraft]);
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const device = params.get('homeDevice') ?? '';
  const history = status === 'authenticated' ? layout?.recentHistory : undefined;
  const catalog = history?.home?.catalog;
  const fresh = location.state?.newConversation === true;
  const [draftTarget, setDraftTarget] = useState<HTMLDivElement | null>(null);
  const showRecents = !device && !fresh && history && catalog;
  const waitingOnly = !device && params.get('homeView') === 'waiting';
  const roster = useWaitingSessions();
  const waiting =
    roster === null
      ? []
      : (roster ??
        history?.sessions.filter((row) => liveSessionActivity(row.liveRun) === 'waiting') ??
        []);
  const list = useMobileSessionList({
    active: Boolean(showRecents && active && !layout?.historyOpen && !pending && !todos),
    scope: location.key,
    sessions: showRecents ? (waitingOnly ? waiting : history.sessions) : [],
    hasMore: !waitingOnly && history?.home?.hasMore,
    loading: history?.loading,
    failed: !!(history?.home?.moreFailed || history?.error),
    loadMore: waitingOnly ? undefined : history?.home?.loadMore,
    onChanged: layout?.refreshHistory
  });
  return (
    <MobileSessionListContext value={list}>
      <div className="mobile-session-home" data-opening-session={Boolean(pending) || undefined}>
        {list.selecting
          ? list.header
          : (!todos || device) && (
              <MobileTopBar
                className="home-mobile-header"
                title={pending || fresh ? interfaceCopy('新会话') : <MobileWordmark />}
                back={
                  fresh && !device && !pending
                    ? {
                        label: interfaceCopy('返回首页'),
                        onBack: () => {
                          if (layout?.beforeNavigate?.() !== false) navigate('/');
                        }
                      }
                    : undefined
                }
                navigation={
                  layout && {
                    open: layout.historyOpen,
                    controls: layout.historyPanelId,
                    onToggle: layout.toggleHistory
                  }
                }
                actions={
                  <>
                    {!pending && !fresh && status === 'authenticated' && (
                      <MobileHomeDevices
                        variant="header"
                        localLabel={user?.deviceName}
                        selected={device}
                        onSelect={(id) => {
                          if (id !== device && layout?.beforeNavigate?.() !== false)
                            setParams((previous) => homeDeviceParams(previous, id), {
                              replace: true
                            });
                        }}
                      />
                    )}
                    {status === 'unauthenticated' && <GuestLoginButton variant="home" />}
                    <MobileHomeActions
                      ready={!pending && surface.ready}
                      presentation={showRecents || fresh ? 'scan' : 'menu'}
                    />
                  </>
                }
              />
            )}
        {device && (
          <MobileDeviceSessions
            key={device}
            deviceId={device}
            identity={status === 'authenticated' && active ? authSubjectId(user) : undefined}
          />
        )}
        <div className="mobile-home-list" hidden={Boolean(device)}>
          {!pending && !device && !todos && (
            <div ref={setDraftTarget} className="mobile-composer-preview" />
          )}
          <div className="mobile-home-overview">
            {!device &&
              (pending ||
                todos ||
                (showRecents ? (
                  <LocalSessions
                    history={history}
                    sessions={list.sessions}
                    active={active}
                    ready={surface.ready}
                    waitingCount={waiting.length}
                  />
                ) : fresh ? (
                  <NewConversation surface={surface} />
                ) : (
                  welcome
                )))}
          </div>
        </div>
        <div
          className="mobile-home-composer"
          hidden={Boolean(device || todos || list.selecting)}
          inert={Boolean(device || todos || list.selecting)}
          aria-hidden={Boolean(device || todos || list.selecting) || undefined}
        >
          <MobileHomeComposerContext value="home">
            <MobileComposerDraftTarget value={draftTarget}>{composer}</MobileComposerDraftTarget>
          </MobileHomeComposerContext>
        </div>
        {list.footer}
        {list.dialogs}
      </div>
    </MobileSessionListContext>
  );
}

const shortcuts = [
  ['项目', applicationCatalog.projects.href, Layers],
  ['文件', applicationCatalog.files.href, Folder],
  ['知识', applicationCatalog.knowledge.href, BookOpen],
  ['能力中心', marketRootPath, null]
] as const;

function FeaturedProgress({ project }: { project: NavigationProject }) {
  const { todos } = useProjectTodos(project.members, 'summary');
  return <MobileProjectProgress segmented todos={todos} sessionCount={project.sessionCount} />;
}

function LocalSessions({
  sessions,
  history,
  active,
  ready,
  waitingCount
}: {
  active: boolean;
  ready: boolean;
  waitingCount: number;
  sessions: Readonly<NonNullable<SessionLayoutContext['recentHistory']>['sessions']>;
  history: NonNullable<SessionLayoutContext['recentHistory']>;
}) {
  const layout = useSharedSessionLayout();
  const { user } = useAuth();
  const activities = useSessionActivities();
  const roster = useWaitingSessions();
  const [params, setParams] = useSearchParams();
  const list = useContext(MobileSessionListContext)!;
  const grouped = params.get('homeView') === 'grouped';
  const waitingOnly = params.get('homeView') === 'waiting';
  function filter(waiting: boolean) {
    const next = new URLSearchParams(params);
    if (waiting) next.set('homeView', 'waiting');
    else next.delete('homeView');
    setParams(next, { replace: true });
  }
  const content = useRef<HTMLElement>(null);
  const scrollTop = history.home?.scrollTop;
  useLayoutEffect(() => {
    if (!active || !scrollTop?.current) return;
    const list = content.current?.closest('.mobile-home-list');
    if (list) {
      list.scrollTop = scrollTop.current;
      scrollTop.current = 0;
    }
  }, [active, scrollTop]);
  function beforeNavigate() {
    if (layout?.beforeNavigate?.() === false) return false;
    if (scrollTop)
      scrollTop.current = content.current?.closest('.mobile-home-list')?.scrollTop ?? 0;
    return true;
  }
  const { home } = history;
  if (!home) return null;
  const { catalog } = home;
  const groups = projectNavigationGroups(catalog.projects);
  const pinned = grouped ? readProjectNavigation(projectNavigationKey(user)).pinned : [];
  const waitingForProject = !groups.length && catalog.loading && !catalog.error;
  const guard = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!beforeNavigate()) event.preventDefault();
  };
  const ordered = grouped
    ? groups.filter(
        (group) =>
          group.lifecycle === 'active' ||
          sessions.some((row) => group.members.some((item) => item.id === row.projectId))
      )
    : [];
  const rank = (group: NavigationProject) => {
    const index = pinned.findIndex((id) => group.members.some((member) => member.id === id));
    return index < 0 ? pinned.length : index;
  };
  ordered.sort((a, b) => rank(a) - rank(b));
  const featured = ordered.find((group) => group.lifecycle === 'active');
  const featuredPinned = featured && rank(featured) < pinned.length;
  const byId = new Map<string, DirectoryProject>();
  const projects = ordered.map((group, index) => {
    const isPinned = rank(group) < pinned.length;
    const href = projectManagementHref(group.id);
    const item = {
      id: group.id,
      name: group.name,
      appearance: group.appearance,
      createHref:
        !list.selecting && group.lifecycle === 'active'
          ? projectHref(group.id) + '&compose=1'
          : undefined,
      action: (
        <Link
          className="mobile-directory-open"
          inert={list.selecting}
          to={href}
          onClick={guard}
          aria-label={interfaceCopy('打开项目') + ' · ' + group.name}
        >
          {isPinned ? <Pin size={15} aria-hidden /> : <ArrowUpRight size={16} aria-hidden />}
        </Link>
      ),
      summary:
        index === 0 && active && group.lifecycle === 'active' ? (
          <Link
            className="mobile-directory-progress"
            inert={list.selecting}
            to={href}
            onClick={guard}
          >
            <span className="sess-sr-only">
              {interfaceCopy(isPinned ? '置顶项目' : '最近项目')} {group.name}
            </span>
            <FeaturedProgress project={group} />
          </Link>
        ) : undefined
    };
    for (const member of group.members) byId.set(member.id, item);
    return item;
  });
  const names = new Map<string, string>();
  if (!grouped) {
    for (const group of groups)
      for (const member of group.members) names.set(member.id, group.name);
  }
  const rows = grouped
    ? sessions.map((session) => ({
        ...session,
        title: mobileSessionTitle(session),
        href: '/session/' + encodeURIComponent(session.id),
        project: session.projectId
          ? (byId.get(session.projectId) ?? {
              id: session.projectId,
              name: interfaceCopy('项目会话')
            })
          : undefined
      }))
    : [];
  const renderRows = (entries: typeof sessions) => (
    <ul>
      {entries.map((session) => (
        <li key={session.id}>
          <MobileRecentSessionRow
            session={session}
            projectName={
              session.projectId
                ? (names.get(session.projectId) ?? interfaceCopy('项目会话'))
                : undefined
            }
            activity={
              activities.get(session.id)?.activity ??
              (roster === undefined ? liveSessionActivity(session.liveRun) : null)
            }
            onClick={guard}
          />
        </li>
      ))}
    </ul>
  );
  const notices = (
    <LoadFailureScope>
      {catalog.error && (
        <LoadFailure
          title={interfaceCopy('项目读取失败')}
          description={catalog.error}
          onRetry={catalog.retry}
          isFetching={catalog.loading}
        />
      )}
      {history.error && (
        <LoadFailure title={history.error} onRetry={home.retry} isFetching={history.loading} />
      )}
    </LoadFailureScope>
  );
  const empty = !waitingOnly && !waitingForProject && !history.error && !sessions.length && (
    <ContentState
      busy={history.loading}
      title={interfaceCopy(history.loading ? '正在读取会话…' : '还没有会话')}
    />
  );
  return (
    <section ref={content} className="mobile-local-sessions" aria-label={interfaceCopy('本机会话')}>
      <div className="mobile-home-tools" inert={list.selecting}>
        <MobileHomeActions presentation="launch" ready={ready} />
        <nav className="mobile-home-shortcuts" aria-label={interfaceCopy('首页快捷入口')}>
          {shortcuts.map(([label, href, Icon]) => (
            <Link key={href} to={href} onClick={guard}>
              <span>
                {Icon ? (
                  <Icon size={22} strokeWidth={1.8} aria-hidden />
                ) : (
                  <NavigationIcon name="capabilities" size={31} />
                )}
              </span>
              {interfaceCopy(label)}
            </Link>
          ))}
        </nav>
      </div>
      {notices}
      <section className="mobile-home-recents" aria-label={interfaceCopy('最近会话')}>
        <header inert={list.selecting}>
          <h2>
            {waitingOnly || grouped ? (
              <Button type="text" inline onClick={() => filter(false)}>
                {interfaceCopy('最近会话')}
              </Button>
            ) : (
              interfaceCopy('最近会话')
            )}
          </h2>
          {(waitingCount > 0 || waitingOnly) && (
            <Button
              type="text"
              className="mobile-home-waiting"
              aria-pressed={waitingOnly}
              onClick={() => filter(!waitingOnly)}
            >
              <span>
                {interfaceCopy('等你确认')}
                <span>{waitingCount}</span>
              </span>
            </Button>
          )}
          {waitingForProject ? (
            <ContentState
              busy
              loadingSize={20}
              className="mobile-featured-loading"
              title={interfaceCopy('正在读取项目…')}
            />
          ) : sessions.length > 0 && history.loading && !home.hasMore ? (
            <LoadingLogo size={18} aria-label={interfaceCopy('正在读取会话…')} />
          ) : null}
          {(waitingOnly || grouped || sessions.length > 0) && (
            <Button
              type="text"
              className="mobile-home-select"
              onClick={waitingOnly || grouped ? () => filter(false) : list.startSelecting}
            >
              {interfaceCopy(waitingOnly || grouped ? '取消' : '多选')}
            </Button>
          )}
        </header>
        {grouped &&
        (projects.length > 0 || rows.some((row) => row.project || row.scheduledTask)) ? (
          <SessionDirectory
            rows={rows}
            projects={projects}
            local
            home
            beforeNavigate={beforeNavigate}
          />
        ) : grouped ? (
          historyDateGroups(rows).map(([date, entries]) => (
            <section key={date} className="mobile-home-date">
              <h3>{date}</h3>
              {renderRows(entries)}
            </section>
          ))
        ) : (
          renderRows(sessions)
        )}
      </section>
      {empty}
      {waitingOnly &&
        !sessions.length &&
        !history.error &&
        (roster === null ? (
          <ContentState title={interfaceCopy('会话读取失败')} />
        ) : history.loading && roster === undefined ? (
          <ContentState busy title={interfaceCopy('正在读取会话…')} />
        ) : (
          <div className="mobile-home-confirmed" role="status">
            <CheckCheck size={22} aria-hidden />
            {interfaceCopy('已处理所有待确认的会话')}
            <Button mobileAction="secondary" onClick={() => filter(false)}>
              {interfaceCopy('查看全部会话')}
            </Button>
          </div>
        ))}
      <MobileHistoryMore
        active={active && !waitingOnly && !layout?.historyOpen && !list.busy}
        hasMore={home.hasMore}
        loading={history.loading}
        failed={home.moreFailed}
        onLoad={home.loadMore}
      />
    </section>
  );
}

const suggestions = [
  ['file-sheet', '检查发布清单', '找出彩排前还要确认的事项'],
  ['calendar', '安排发布会彩排', '创建日程并核对时间地点'],
  ['meeting-notes', '整理会议纪要', '提炼结论和负责人的行动项']
] as const;

function NewConversation({ surface }: { surface: SessionComposerSurface }) {
  return (
    <section className="mobile-new-conversation">
      {surface.projectPicker}
      <header>
        <h2>{interfaceCopy('今天想先做什么？')}</h2>
        <p>{interfaceCopy('选择一项任务，或从下方开始输入')}</p>
      </header>
      {suggestions.map(([icon, title, prompt]) => (
        <ListItemButton
          key={icon}
          variant="row"
          disabled={!surface.ready}
          onClick={() =>
            surface.preparePrompt(
              [surface.value, interfaceCopy(title), interfaceCopy(prompt)]
                .filter(Boolean)
                .join('\n')
            )
          }
        >
          <span>
            <SpectrumIcon name={icon} size={22} fitArtwork />
          </span>
          <span>
            <strong>{interfaceCopy(title)}</strong>
            <small>{interfaceCopy(prompt)}</small>
          </span>
          <img src={nextIcon} alt="" />
        </ListItemButton>
      ))}
    </section>
  );
}
