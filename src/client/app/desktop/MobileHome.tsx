import {
  Button,
  ContentState,
  IconButton,
  ListItemButton,
  LoadingLogo
} from '@keeco/components/basic';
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
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import editIcon from '@keeco/shared/assets/mobile/squarePen.svg';
import searchIcon from '@keeco/shared/assets/mobile/search.svg';
import headerSearchIcon from '@keeco/shared/assets/mobile/searchHome.svg';
import filterIcon from '@keeco/shared/assets/mobile/listFilter.svg';
import nextIcon from '@keeco/shared/assets/mobile/chevronRight.svg';
import meetingIcon from '@keeco/shared/assets/mobile/audioLines.svg';
import capabilitiesIcon from '@keeco/shared/assets/mobile/layoutGrid.svg';
import { SessionDirectory, type DirectoryProject } from '../session/SessionDirectory';
import { ArrowUpRight, Pin, X } from 'lucide-react';
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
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
import { homeDeviceParams, peerDirectoryView } from './isDesktopHome';
import { MobileHomeDevices } from './MobileHomeDevices';
import { MobileDeviceSessions } from './MobileDeviceSessions';
import { MobileProjectProgress, useProjectTodos } from '../session/MobileProjectProgress';
import './MobileHome.css';

function search(category?: 'sessions') {
  window.dispatchEvent(new CustomEvent('keeco:open-search', { detail: category }));
}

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
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const device = params.get('homeDevice') ?? '';
  const directoryView = device && peerDirectoryView(params);
  const history = status === 'authenticated' ? layout?.recentHistory : undefined;
  const catalog = history?.home?.catalog;
  const fresh = location.state?.newConversation === true;
  const [draftTarget, setDraftTarget] = useState<HTMLDivElement | null>(null);
  const showRecents =
    !device &&
    !fresh &&
    history &&
    catalog &&
    (history.sessions.length ||
      catalog.projects.some((p) => p.lifecycle === 'active') ||
      history.error ||
      catalog.error ||
      history.loading ||
      catalog.loading);
  return (
    <div className="mobile-session-home" data-opening-session={Boolean(pending) || undefined}>
      {(!todos || device) && (
        <MobileTopBar
          className="home-mobile-header"
          title={pending ? interfaceCopy('新会话') : <MobileWordmark />}
          navigation={
            layout && {
              open: layout.historyOpen,
              controls: layout.historyPanelId,
              onToggle: layout.toggleHistory
            }
          }
          actions={
            <>
              {!pending && status === 'authenticated' && (
                <MobileHomeDevices
                  variant="header"
                  localLabel={user?.deviceName}
                  selected={device}
                  onSelect={(id) => {
                    if (id !== device && layout?.beforeNavigate?.() !== false)
                      setParams((previous) => homeDeviceParams(previous, id), { replace: true });
                  }}
                />
              )}
              {showRecents && !pending ? (
                <IconButton
                  label={interfaceCopy('新会话')}
                  icon={<img className="mobile-line-icon" alt="" src={editIcon} />}
                  disabled={!surface.ready}
                  onClick={() => layout?.requestNewSession?.()}
                />
              ) : (
                <IconButton
                  surface="soft"
                  label={interfaceCopy(
                    directoryView ? '全部会话' : device ? '搜索会话' : '搜索全部内容'
                  )}
                  icon={
                    directoryView ? (
                      <X size={20} />
                    ) : (
                      <img className="mobile-line-icon" alt="" src={headerSearchIcon} />
                    )
                  }
                  onClick={() => {
                    if (!device) return search();
                    if (layout?.beforeNavigate?.() === false) return;
                    const next = new URLSearchParams(params);
                    next.delete('homeProject');
                    if (directoryView) next.delete('homeView');
                    else next.set('homeView', 'search');
                    setParams(next, { replace: Boolean(directoryView) });
                  }}
                />
              )}
              {status === 'unauthenticated' && <GuestLoginButton variant="home" />}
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
                <LocalSessions history={history} active={active} />
              ) : fresh || catalog ? (
                <NewConversation surface={surface} />
              ) : (
                welcome
              )))}
        </div>
      </div>
      <div
        className="mobile-home-composer"
        hidden={Boolean(device || todos)}
        inert={Boolean(device || todos)}
        aria-hidden={Boolean(device || todos) || undefined}
      >
        <MobileHomeComposerContext value>
          <MobileComposerDraftTarget value={draftTarget}>{composer}</MobileComposerDraftTarget>
        </MobileHomeComposerContext>
      </div>
    </div>
  );
}

const shortcuts = [
  ['task', '我的待办', applicationCatalog.todos.href],
  ['folder', '文件', applicationCatalog.files.href],
  ['meeting', '会议记录', '/files/meetings'],
  ['agent', '能力中心', marketRootPath]
] as const;

function FeaturedProgress({ project }: { project: NavigationProject }) {
  const { todos } = useProjectTodos(project.members, 'summary');
  return <MobileProjectProgress segmented todos={todos} sessionCount={project.sessionCount} />;
}

function LocalSessions({
  history,
  active
}: {
  active: boolean;
  history: NonNullable<SessionLayoutContext['recentHistory']>;
}) {
  const layout = useSharedSessionLayout();
  const { user } = useAuth();
  const { sessions, home } = history;
  if (!home) return null;
  const { catalog } = home;
  const groups = projectNavigationGroups(catalog.projects);
  const pinned = readProjectNavigation(projectNavigationKey(user)).pinned;
  const waitingForProject = !groups.length && catalog.loading && !catalog.error;
  const guard = (event: MouseEvent<HTMLAnchorElement>) => {
    if (layout?.beforeNavigate?.() === false) event.preventDefault();
  };
  const ordered = groups.filter(
    (group) =>
      group.lifecycle === 'active' ||
      sessions.some((row) => group.members.some((item) => item.id === row.projectId))
  );
  const rank = (group: NavigationProject) => {
    const index = pinned.findIndex((id) => group.members.some((member) => member.id === id));
    return index < 0 ? pinned.length : index;
  };
  ordered.sort((a, b) => rank(a) - rank(b));
  const byId = new Map<string, DirectoryProject>();
  const projects = ordered.map((group, index) => {
    const isPinned = rank(group) < pinned.length;
    const href = projectManagementHref(group.id);
    const item = {
      id: group.id,
      name: group.name,
      appearance: group.appearance,
      createHref: group.lifecycle === 'active' ? projectHref(group.id) + '&compose=1' : undefined,
      action: (
        <Link
          className="mobile-directory-open"
          to={href}
          onClick={guard}
          aria-label={interfaceCopy('打开项目') + ' · ' + group.name}
        >
          {isPinned ? <Pin size={15} aria-hidden /> : <ArrowUpRight size={16} aria-hidden />}
        </Link>
      ),
      summary:
        index === 0 && active && group.lifecycle === 'active' ? (
          <Link className="mobile-directory-progress" to={href} onClick={guard}>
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
  const rows = sessions.map((session) => ({
    ...session,
    href: '/session/' + encodeURIComponent(session.id),
    project: session.projectId
      ? (byId.get(session.projectId) ?? { id: session.projectId, name: interfaceCopy('项目会话') })
      : undefined
  }));
  return (
    <section className="mobile-local-sessions" aria-label={interfaceCopy('本机会话')}>
      {waitingForProject && (
        <ContentState
          busy
          className="mobile-featured-loading"
          title={interfaceCopy('正在读取项目…')}
        />
      )}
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
      <SessionDirectory
        rows={rows}
        projects={projects}
        local
        home
        beforeNavigate={layout?.beforeNavigate}
        actions={
          <>
            {!waitingForProject && sessions.length > 0 && history.loading && (
              <LoadingLogo size={18} aria-label={interfaceCopy('正在读取会话…')} />
            )}
            <IconButton
              label={interfaceCopy('搜索全部内容')}
              icon={<img className="mobile-line-icon" src={searchIcon} alt="" />}
              onClick={() => search()}
            />
            <IconButton
              label={interfaceCopy('会话筛选')}
              icon={<img className="mobile-line-icon" src={filterIcon} alt="" />}
              onClick={() => search('sessions')}
            />
          </>
        }
      />
      {!waitingForProject && !history.error && !sessions.length && (
        <ContentState
          busy={history.loading}
          title={interfaceCopy(history.loading ? '正在读取会话…' : '还没有会话')}
        />
      )}
      {home.hasMore && (
        <Button type="text" block loading={history.loading} onClick={home.loadMore}>
          {interfaceCopy(home.moreFailed ? '重新读取较早的会话' : '更多会话')}
        </Button>
      )}
      <nav className="mobile-home-shortcuts" aria-label={interfaceCopy('首页快捷入口')}>
        {shortcuts.map(([name, label, href]) => (
          <Link key={name} to={href} onClick={guard}>
            <span>
              {name === 'meeting' || name === 'agent' ? (
                <img
                  src={name === 'meeting' ? meetingIcon : capabilitiesIcon}
                  width={name === 'meeting' ? 32 : 34}
                  alt=""
                />
              ) : (
                <SpectrumIcon name={name} size={28.769} fitArtwork />
              )}
            </span>
            {interfaceCopy(label)}
          </Link>
        ))}
      </nav>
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
