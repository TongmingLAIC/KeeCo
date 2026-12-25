import { ContentState, LoadingLogo } from '@keeco/components/basic';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { GuestLoginButton } from '@keeco/components/advanced/auth/GuestAccess';
import {
  MobileComposerDraftTarget,
  MobileHomeComposerContext
} from '@keeco/components/mobile/MobileHomeComposerContext';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { MobileWordmark } from '@keeco/components/mobile/MobileWordmark';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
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
import { SessionDirectory } from '../session/SessionDirectory';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useSharedSessionLayout, type SessionLayoutContext } from '../session/SessionLayoutContext';
import type { SessionComposerSurface } from '../session/SessionComposerAdapter';
import { MobileHomeTools, MobileRecents, NewConversation } from './MobileHomeSections';
import { homeDeviceParams, peerHomePath, peerDirectoryView } from '@keeco/shared/menu/homeDevice';
import { MobileHomeActions } from './MobileHomeActions';
import { MobileHomeDevices } from './MobileHomeDevices';
import { MobileDeviceSessions } from './MobileDeviceSessions';
import { sessionProjects } from '../plugins/sessionProjects';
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
  const peerView = device && peerDirectoryView(params);
  const history = status === 'authenticated' ? layout?.recentHistory : undefined;

  const fresh =
    location.state?.newConversation === true || Boolean(device && params.has('homeProject'));
  const [draftTarget, setDraftTarget] = useState<HTMLDivElement | null>(null);
  const showRecents = !device && !fresh && history?.home;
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
                title={
                  pending || fresh ? (
                    interfaceCopy('新会话')
                  ) : peerView ? (
                    interfaceCopy(peerView === 'projects' ? '项目' : '搜索')
                  ) : (
                    <MobileWordmark />
                  )
                }
                back={
                  (fresh || peerView) && !pending
                    ? {
                        label: interfaceCopy('返回首页'),
                        onBack: () => {
                          if (layout?.beforeNavigate?.() !== false)
                            navigate(device ? peerHomePath(device) : '/');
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
                      presentation={device || showRecents || fresh ? 'scan' : 'menu'}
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
  const [params] = useSearchParams();
  const list = useContext(MobileSessionListContext)!;
  const grouped = params.get('homeView') === 'grouped';
  const waitingOnly = params.get('homeView') === 'waiting';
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
  const guard = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!beforeNavigate()) event.preventDefault();
  };
  const directory =
    catalog &&
    sessionProjects?.mobileDirectory({
      catalog,
      user,
      grouped,
      sessions,
      active,
      selecting: list.selecting,
      guard
    });
  const { projects = [], byId, names, waitingForProject } = directory ?? {};
  const rows = grouped
    ? sessions.map((session) => ({
        ...session,
        title: mobileSessionTitle(session),
        href: '/session/' + encodeURIComponent(session.id),
        lifecycle: session.lifecycle === 'archived' ? ('archived' as const) : ('active' as const),
        project: session.projectId
          ? (byId?.get(session.projectId) ?? {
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
                ? (names?.get(session.projectId) ?? interfaceCopy('项目会话'))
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
      {catalog?.error && (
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
    <section ref={content} className="mobile-home-sessions" aria-label={interfaceCopy('本机会话')}>
      <MobileHomeTools ready={ready} selecting={list.selecting} guard={guard} />
      {notices}
      <MobileRecents
        waitingCount={waitingCount}
        confirmed={
          !sessions.length &&
          !history.error &&
          roster !== null &&
          !(history.loading && roster === undefined)
        }
        selecting={list.selecting}
        onSelect={sessions.length ? list.startSelecting : undefined}
        actions={
          waitingForProject ? (
            <ContentState
              busy
              loadingSize={20}
              className="mobile-featured-loading"
              title={interfaceCopy('正在读取项目…')}
            />
          ) : sessions.length > 0 && history.loading && !home.hasMore ? (
            <LoadingLogo size={18} aria-label={interfaceCopy('正在读取会话…')} />
          ) : null
        }
      >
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
          historyDateGroups([...sessions]).map(([date, entries]) => (
            <section key={date} className="mobile-home-date">
              <h3>{date}</h3>
              {renderRows(entries)}
            </section>
          ))
        ) : (
          renderRows(sessions)
        )}
      </MobileRecents>
      {empty}
      {waitingOnly &&
        !sessions.length &&
        !history.error &&
        (roster === null ? (
          <ContentState title={interfaceCopy('会话读取失败')} />
        ) : history.loading && roster === undefined ? (
          <ContentState busy title={interfaceCopy('正在读取会话…')} />
        ) : null)}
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
