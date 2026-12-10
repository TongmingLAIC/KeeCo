import { TodoHomeSection } from './TodoHomeSection';
import { IconButton } from '@keeco/components/basic';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { useTranslation } from 'react-i18next';
import { WhiteboardDialog, useWhiteboardCommands } from '@keeco/plugins/whiteboard/client';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Bell, Search, Settings2 } from 'lucide-react';
import { NavigationMenuIcon } from '@keeco/components/basic/NavigationMenuIcon';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { applicationCatalog } from '../../shared/applications/catalog';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { ApplicationGlyph as SharedApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import {
  OfficePreviewProvider,
  useOfficePreview
} from '@keeco/plugins/documents/client/OfficePreview';
import { readOpenOfficeDocument } from '@keeco/plugins/documents/client/openOfficeDocument';
import { useSessionExtensions } from '../session/useSessionExtensions';
import SessionComposerAdapter, {
  type SessionComposerSurface
} from '../session/SessionComposerAdapter';
import { useSessionView } from '../session/useSessionView';
import { useSharedSessionLayout } from '../session/SessionLayout';
import { loadSessionDraftAgent, saveSessionDraftAgent } from '../session/sessionDraft';
import type { AgentInputComposerAgent } from '@keeco/components/advanced';
import { InsetComposerContext } from '@keeco/components/advanced/AgentInputComposer';
import { ApplicationIcon } from '../workspace/applications';
import { WorkspaceSearch } from './WorkspaceSearch';
import { HomeOverview } from './HomeOverview';
import { PendingFirstMessage } from '../session/SessionUserBubble';
import { HomeWelcome } from './HomeWelcome';
import './DesktopHome.css';
import './HomeOverview.css';
import { MobileHomeDevices } from './MobileHomeDevices';
import { MobileDeviceSessions } from './MobileDeviceSessions';
import { MobileHomeActions } from './MobileHomeActions';
import '../session/session.css';
import '../session/conversation.css';
import '../session/projects.css';

const apps = (
  ['files', 'knowledge', 'memory', 'highlights', 'agents', 'automation', 'market'] as const
).map((id) => ({
  ...applicationCatalog[id],
  short: applicationCatalog[id].name,
  to: applicationCatalog[id].href
}));

interface DesktopHomeProps {
  unified?: boolean;
  openingText?: string | undefined;
  background?: boolean;
  docked?: boolean;
  composerHidden?: boolean;
  minimizedApplicationIds?: string[];
  windowCards?: ReactNode;
}

export default function DesktopHome(props: DesktopHomeProps) {
  useInterfaceLanguage();
  useTranslation();
  const { user } = useAuth();
  return (
    <OfficePreviewProvider key={authSubjectId(user) ?? user?.id ?? 'guest'}>
      <HomeSession {...props} />
    </OfficePreviewProvider>
  );
}

function HomeSession(props: DesktopHomeProps) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const location = useLocation();
  const session = useSessionView(null);
  const navigate = useNavigate();
  const [drawingError, setDrawingError] = useState('');
  const [drawing, setDrawing] = useState<{ id: string; title: string }>();
  const [drawingPrefill, setDrawingPrefill] = useState<{
    text: string;
    files?: File[];
    attachmentIds?: string[];
    key: string;
  }>();
  const drawingSequence = useRef(0);
  useEffect(() => {
    const request = location.state?.whiteboardPrefill;
    if (!request || typeof request.text !== 'string') return;
    setDrawingPrefill({ ...request, key: `whiteboard-route-${++drawingSequence.current}` });
    const state = { ...location.state };
    delete state.whiteboardPrefill;
    void navigate(location.pathname + location.search, { replace: true, state });
  }, [location.pathname, location.search, location.state, navigate]);
  const whiteboard = useWhiteboardCommands({
    enabled: Boolean(user),
    scope: (authSubjectId(user) ?? user?.id ?? 'guest') + ':new',
    onOpen: (board) => {
      setDrawingError('');
      setDrawing(board);
    },
    onError: setDrawingError
  });
  const office = useOfficePreview();
  const openedDocument = useRef<string | null>(null);
  useEffect(() => {
    const file = readOpenOfficeDocument(location.state);
    if (!file || openedDocument.current === file.documentId) return;
    openedDocument.current = file.documentId;
    const rest = { ...(location.state as Record<string, unknown>) };
    delete rest.openOfficeDocument;
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: rest }
    );
    void office.openOfficePreview(file);
  }, [location.pathname, location.search, location.state, navigate, office.openOfficePreview]);
  const [generation, setGeneration] = useState(0);
  const contributions = useSessionExtensions({
    scopeKey: `home:${authSubjectId(user) ?? 'guest'}:${generation}`
  });
  const [agent, setAgent] = useState<AgentInputComposerAgent | undefined>(() =>
    loadSessionDraftAgent(user?.id, 'new')
  );
  const params = new URLSearchParams(location.search);
  const homeActive = !props.background && !props.composerHidden && !params.has('homeDevice');
  return (
    <>
      {contributions.surface}
      <SessionComposerAdapter
        promptForModelSetup={homeActive}
        loadPluginMentions={
          homeActive && params.get('homeView') !== 'todos' && params.get('homeTab') !== 'todos'
        }
        contributions={contributions.composer}
        key={generation}
        scope="new"
        locked={Boolean(props.openingText)}
        freshStartKey={props.unified && location.state?.newConversation ? location.key : undefined}
        workspaceCommands={whiteboard.commands}
        workspaceCommandError={drawingError}
        prefill={drawingPrefill}
        session={session}
        agentId={agent?.id}
        agentInstallationId={agent?.installationId}
        agentInstallationRevisionId={agent?.installationRevisionId}
        agentName={agent?.name}
        onAgentChange={(next) => {
          setAgent(next);
          saveSessionDraftAgent(user?.id, 'new', next);
        }}
        projectContext={{
          projectId: null,
          onChange: (id) => {
            if (id) navigate('/session?project=' + encodeURIComponent(id) + '&compose=1');
          },
          onRestore: () => {
            setDrawingPrefill(undefined);
            setGeneration((current) => current + 1);
          }
        }}
        renderSurface={(surface) => (
          <DesktopHomeShell
            {...props}
            surface={surface}
            pendingText={session.pendingFirstMessage ?? props.openingText}
          />
        )}
      />
      {drawing && (
        <WhiteboardDialog
          boardId={drawing.id}
          onClose={() => setDrawing(undefined)}
          onAsk={(text, files, attachmentIds) =>
            setDrawingPrefill({
              text,
              files,
              attachmentIds,
              key: `whiteboard-use-${++drawingSequence.current}`
            })
          }
        />
      )}
    </>
  );
}

function DesktopHomeShell({
  unified = false,
  background = false,
  docked = false,
  composerHidden = false,
  minimizedApplicationIds = [],
  windowCards,
  surface,
  openingText,
  pendingText
}: DesktopHomeProps & { surface: SessionComposerSurface; pendingText?: string | undefined }) {
  useInterfaceLanguage();
  const { profile: branding } = useBranding();
  const mobile = useCompactViewport();
  const overviewAvailable = useHostFeature('homeOverview');
  const sessionLayout = useSharedSessionLayout();
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const signedIn = status === 'authenticated';
  const navigate = useNavigate();
  const [searchOpen, setSearchOpen] = useState(false);
  const [homeParams, setHomeParams] = useSearchParams();
  useEffect(() => {
    if (homeParams.get('homeTab') !== 'todos') return;
    const next = new URLSearchParams(homeParams);
    next.delete('homeTab');
    if (!next.has('homeView')) next.set('homeView', 'todos');
    setHomeParams(next, { replace: true });
  }, [homeParams, setHomeParams]);
  const selectedDevice = homeParams.get('homeDevice') ?? '';
  const todoPage = homeParams.get('homeView') === 'todos';
  const selectDevice = (id: string) => {
    setHomeParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (id) next.set('homeDevice', id);
        else next.delete('homeDevice');
        return next;
      },
      { replace: true }
    );
  };
  const [dockHost, setDockHost] = useState<HTMLElement | null>(null);
  const [dockAccountHost, setDockAccountHost] = useState<HTMLElement | null>(null);
  const [dockOverlayHost, setDockOverlayHost] = useState<HTMLElement | null>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const composerDock = useRef<HTMLDivElement>(null);
  const centered = !background && minimizedApplicationIds.length === 0;
  const inlineComposer = centered && !mobile && !composerHidden && !pendingText;
  useEffect(() => {
    if (mobile) {
      setDockHost(null);
      setDockAccountHost(null);
      setDockOverlayHost(null);
      return;
    }
    const connectDock = () => {
      setDockHost(document.getElementById('keeco-desktop-dock-actions'));
      setDockAccountHost(document.getElementById('keeco-desktop-dock-account'));
      setDockOverlayHost(document.getElementById('keeco-desktop-dock-overlays'));
    };
    connectDock();
    // The parent subscribes to the viewport too. Reconnect after its dock has
    // mounted when resizing from a phone layout back to a desktop layout.
    const frame = requestAnimationFrame(connectDock);
    return () => cancelAnimationFrame(frame);
  }, [mobile]);
  useEffect(() => {
    if (mobile) return;
    const dock = composerDock.current;
    const workspace = dock?.closest<HTMLElement>('.desktop-workspace');
    if (!dock || !workspace) return;
    const updateReservedSpace = () => {
      const dockRect = dock.getBoundingClientRect();
      if (!dockRect.height) return;
      const reserved = workspace.getBoundingClientRect().bottom - dockRect.top + 16;
      workspace.style.setProperty('--desktop-composer-reserved', `${Math.ceil(reserved)}px`);
    };
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateReservedSpace);
    observer?.observe(dock);
    observer?.observe(workspace);
    window.addEventListener('resize', updateReservedSpace);
    updateReservedSpace();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateReservedSpace);
      workspace.style.removeProperty('--desktop-composer-reserved');
    };
  }, [mobile, inlineComposer, composerHidden, centered]);
  useEffect(() => {
    if (unified) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [unified]);

  function closeSearch() {
    setSearchOpen(false);
    requestAnimationFrame(() => searchButton.current?.focus());
  }

  const account = (
    <ControlButton
      className="os-account"
      aria-label={signedIn ? interfaceCopy('个人中心') : interfaceCopy('登录 KeeCo')}
      onClick={() =>
        signedIn ? navigate(applicationCatalog.profile.href) : requestLogin('manual')
      }
    >
      {signedIn ? user?.name?.slice(0, 2) || interfaceCopy('我') : interfaceCopy('登录')}
    </ControlButton>
  );
  const desktopActions = (
    <div className="os-topbar-actions">
      <ControlButton
        ref={searchButton}
        data-control="workspace-search"
        aria-label={interfaceCopy('搜索工作空间')}
        aria-expanded={searchOpen}
        onClick={() => {
          setSearchOpen(true);
        }}
      >
        <Search size={19} />
      </ControlButton>
      <Link to="/notifications" data-control="notifications" aria-label={interfaceCopy('通知中心')}>
        <Bell size={19} />
      </Link>
      <Link to="/settings?section=general" aria-label={interfaceCopy('系统设置')}>
        <Settings2 size={19} />
      </Link>
      {account}
    </div>
  );
  const dockActions = (
    <div className="os-topbar-actions">
      <ControlButton
        ref={searchButton}
        data-control="workspace-search"
        aria-label={interfaceCopy('搜索工作空间')}
        aria-expanded={searchOpen}
        onClick={() => {
          setSearchOpen(true);
        }}
      >
        <ApplicationIcon index={6} icon={Search} tone="slate" />
        <span>{interfaceCopy('搜索')}</span>
      </ControlButton>
      <Link to="/notifications" data-control="notifications" aria-label={interfaceCopy('通知中心')}>
        <ApplicationIcon index={6} icon={Bell} tone="slate" />
        <span>{applicationCatalog.notifications.name}</span>
      </Link>
    </div>
  );
  const dockAccount = (
    <ControlButton
      aria-label={signedIn ? interfaceCopy('个人中心') : interfaceCopy('登录 KeeCo')}
      onClick={() =>
        signedIn ? navigate(applicationCatalog.profile.href) : requestLogin('manual')
      }
    >
      <SharedApplicationGlyph icon={applicationCatalog.profile.icon} size={24} />
      <span>{signedIn ? applicationCatalog.profile.name : interfaceCopy('未登录')}</span>
    </ControlButton>
  );

  // The phone overview stays mounted behind a selected device; its home panels wait until it is in view.
  const welcome = (active = true, composer?: ReactNode) =>
    pendingText ? (
      <PendingFirstMessage text={pendingText} accepted={Boolean(openingText)} />
    ) : (
      <HomeWelcome
        active={active}
        composer={composer}
        reportStartupPending={
          unified && active ? sessionLayout?.reportHomeStartupPending : undefined
        }
        pluginMentions={active ? surface.pluginMentions : undefined}
      />
    );
  const sessionComposeCard = (
    <section className="os-card os-session-compose" aria-label={interfaceCopy('向 KeeCo 发消息')}>
      {surface.composer}
    </section>
  );
  const welcomeComposer = (
    <div className="workspace-home-composer home-welcome-composer">
      <InsetComposerContext value={true}>{sessionComposeCard}</InsetComposerContext>
    </div>
  );

  const searchPanel = !unified && (
    <WorkspaceSearch
      open={searchOpen}
      signedIn={signedIn}
      onClose={closeSearch}
      beforeNavigate={sessionLayout?.beforeNavigate}
      onLogin={() => {
        closeSearch();
        requestLogin('manual');
      }}
    />
  );

  // The phone header retains the shared navigation and connection flows.
  const homeMobileHeader = mobile && unified && (
    <header className="home-mobile-header">
      {sessionLayout && (
        <IconButton
          htmlType="button"
          shape="circle"
          icon={<NavigationMenuIcon />}
          className="home-mobile-header-button mobile-navigation-trigger"
          label={interfaceCopy('展开导航')}
          aria-expanded={sessionLayout.historyOpen}
          onClick={() => sessionLayout.toggleHistory()}
        />
      )}
      <h1 className="home-mobile-header-title">KeeCo</h1>
      <div className="home-mobile-header-actions">
        <IconButton
          shape="circle"
          icon={<Search size={22} aria-hidden />}
          ref={searchButton}
          htmlType="button"
          className="home-mobile-header-button"
          label={interfaceCopy('搜索全部内容')}
          onClick={() => window.dispatchEvent(new Event('keeco:open-search'))}
        />
        <MobileHomeActions />
      </div>
    </header>
  );

  if (unified && mobile)
    return (
      <div className="mobile-session-home" data-opening-session={Boolean(pendingText) || undefined}>
        {(!todoPage || pendingText) && homeMobileHeader}
        {!todoPage && !pendingText && (
          <MobileHomeDevices selected={selectedDevice} onSelect={selectDevice} />
        )}
        <div className="mobile-home-list">
          {selectedDevice && (
            <MobileDeviceSessions key={selectedDevice} deviceId={selectedDevice} />
          )}
          <div className="mobile-home-overview" hidden={Boolean(selectedDevice)}>
            {pendingText ? (
              welcome()
            ) : todoPage ? (
              overviewAvailable ? (
                <HomeOverview compact active={!selectedDevice} />
              ) : (
                <TodoHomeSection active={!selectedDevice} />
              )
            ) : (
              welcome(!background && !selectedDevice)
            )}
          </div>
        </div>
        <div
          className="mobile-home-composer"
          hidden={Boolean(selectedDevice) || (todoPage && !pendingText)}
          inert={Boolean(selectedDevice) || (todoPage && !pendingText)}
          aria-hidden={Boolean(selectedDevice) || (todoPage && !pendingText) || undefined}
        >
          {sessionComposeCard}
        </div>
      </div>
    );

  if (unified || todoPage)
    return (
      <>
        {homeMobileHeader}
        {todoPage && overviewAvailable && signedIn && !pendingText ? (
          <HomeOverview composer={sessionComposeCard} active={!background} />
        ) : (
          <section className="workspace-home" aria-label={interfaceCopy('首页')}>
            <div
              className="workspace-home-content"
              data-session-home={!todoPage || Boolean(pendingText) || undefined}
              data-home-welcome={(!todoPage && !pendingText) || undefined}
              data-opening-session={Boolean(pendingText) || undefined}
            >
              {pendingText ? (
                <>
                  <div className="sess-conversation-header" data-placeholder aria-hidden="true" />
                  <PendingFirstMessage text={pendingText} accepted={Boolean(openingText)} />
                  <div className="workspace-home-composer">{sessionComposeCard}</div>
                </>
              ) : todoPage ? (
                <>
                  <TodoHomeSection active={!background} />
                  {/* Kept mounted for draft retention, but inert: hidden content must not
                      keep focusable send/project controls in the tab and a11y tree. */}
                  <div className="workspace-home-composer" hidden inert aria-hidden="true">
                    {sessionComposeCard}
                  </div>
                </>
              ) : (
                <>
                  {welcome(!background)}
                  {welcomeComposer}
                </>
              )}
            </div>
          </section>
        )}
        {searchPanel}
      </>
    );

  return (
    <main
      className={`os-desktop${mobile ? ' os-mobile' : ''}${signedIn ? '' : ' os-desktop-guest'}${centered ? ' os-desktop-centered' : ''}`}
      aria-label={interfaceCopy('桌面')}
    >
      <header className="os-topbar" inert={background && mobile}>
        <Link to="/" className="os-brand" aria-label={branding.productName}>
          <img
            className="os-brand-logo-light"
            src={resolveBrandingAsset(branding, 'logo', '/logo.svg')}
            alt=""
            data-brand-asset={branding.assets.logo ? 'custom' : undefined}
          />
          <img
            className="os-brand-logo-dark"
            src={resolveBrandingAsset(branding, 'logo_dark', '/logo-dark.svg')}
            alt=""
            data-brand-asset={branding.assets.logo_dark ? 'custom' : undefined}
          />
        </Link>
        {dockHost ? createPortal(dockActions, dockHost) : (mobile || !docked) && desktopActions}
        {dockAccountHost && createPortal(dockAccount, dockAccountHost)}
      </header>
      <div className="os-desktop-content" data-home-welcome={inlineComposer || undefined}>
        {!background && welcome(true, inlineComposer ? welcomeComposer : undefined)}
        {signedIn && (!inlineComposer || windowCards) && (
          <div className="os-desktop-grid" inert={background} aria-hidden={background}>
            {!mobile && windowCards}
          </div>
        )}
        {!inlineComposer && (
          <div
            ref={composerDock}
            className="os-desktop-compose-dock"
            hidden={composerHidden}
            inert={composerHidden}
            aria-hidden={composerHidden || undefined}
          >
            {sessionComposeCard}
          </div>
        )}
      </div>
      {dockOverlayHost ? createPortal(searchPanel, dockOverlayHost) : searchPanel}
      {mobile && <MobileNavigation />}
    </main>
  );
}

function MobileNavigation() {
  useInterfaceLanguage();
  return (
    <nav aria-label={interfaceCopy('应用底部导航')} className="os-mobile-navigation">
      <Link to="/" aria-current="page">
        <SharedApplicationGlyph icon={applicationCatalog.desktop.icon} size={22} />
        <span>{applicationCatalog.desktop.name}</span>
      </Link>
      {apps
        .filter((_, i) => [0, 1, 4, 5].includes(i))
        .map((app) => (
          <Link key={app.name} to={app.to}>
            <SharedApplicationGlyph icon={app.icon} size={22} />
            <span>{app.short}</span>
          </Link>
        ))}
    </nav>
  );
}
