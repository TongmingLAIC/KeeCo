import { ContentState } from '@keeco/components/basic';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { keePanelViews } from '@keeco/shared/pluginUI/keePanel';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import type { WorkspaceProjectAgendaContribution } from '@keeco/shared/pluginUI/workspaceProjectAgenda';
import type { WorkspaceProjectDetailsContribution } from '@keeco/shared/pluginUI/workspaceProjectDetails';
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react';
import { MemoryRouter, UNSAFE_LocationContext, useLocation, useNavigate } from 'react-router-dom';
import { capabilitySection, capabilitySections } from './capabilitySections';
import { useKeeHomeSession } from '../session/residentHomeSession';
import type { SessionTab } from './useWorkspaceTabs';
import {
  WorkspaceActiveMainTabContext,
  WorkspaceActiveMainTabRegistryContext,
  WorkspaceMainTabRequestContext,
  WorkspaceMainTabsContext,
  type WorkspaceMainTabKind,
  type WorkspaceMainTabRequest,
  type WorkspaceMainTabsApi
} from '@keeco/shared/pluginUI/workspaceMainTabs';

const projectDetails = optionalContribution<WorkspaceProjectDetailsContribution>(
  'workspace.projectDetails',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.projectDetails.ts',
    { eager: true, import: 'default' }
  )
);
const projectAgenda = optionalContribution<WorkspaceProjectAgendaContribution>(
  'workspace.projectAgenda',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.projectAgenda.ts',
    { eager: true, import: 'default' }
  )
);
const useProjectContribution = projectAgenda?.useProjectContribution ?? (() => undefined);
const CapabilitiesPage = lazy(() => import('../pages/CapabilitiesPage'));
const MainTabSettings = lazy(() =>
  import('../settings/settingsTabContent').then((module) => ({ default: module.MainTabSettings }))
);
const MainTabKee = lazy(() =>
  import('./MainTabKee').then((module) => ({ default: module.MainTabKee }))
);
const MainTabMaterials = lazy(() =>
  import('./MainTabMaterials').then((module) => ({ default: module.MainTabMaterials }))
);

const KEE_VIEW_DEFAULT = 'overview';
function isKeePanelView(value: string): boolean {
  return (keePanelViews as readonly string[]).includes(value);
}

/** The session window's main tabs carry the retired dock panel's surfaces. */
export const MARKET_TAB_KEY = 'market';
export const PROJECT_DETAILS_TAB_KEY = 'project-details';
export const MATERIALS_TAB_KEY = 'materials';
export const SETTINGS_TAB_KEY = 'settings';
export const KEE_TAB_KEY = 'kee';
export const MATERIALS_SECTION_DEFAULT = 'self';
const MARKET_CATEGORY_DEFAULT = 'plugins';

function isMarketCategory(value: unknown): value is string {
  return capabilitySections.some((item) => item.key === value);
}

const MATERIAL_TAB_SECTIONS = [
  'self',
  'local',
  'templates',
  'tenant',
  'all',
  'knowledge',
  'memory',
  'highlights',
  'meetings',
  'sources'
] as const;
function isMaterialSection(value: unknown): value is string {
  return typeof value === 'string' && (MATERIAL_TAB_SECTIONS as readonly string[]).includes(value);
}

export type WorkspaceMainTab = Extract<SessionTab, { kind: WorkspaceMainTabKind }>;

/** Re-exported for host callers; plugin modules import the shared sink directly. */
export {
  useWorkspaceMainTabs,
  useWorkspaceActiveMainTab,
  type WorkspaceMainTabRequest,
  type WorkspaceMainTabsApi
} from '@keeco/shared/pluginUI/workspaceMainTabs';

/**
 * Workspace-level open requests: the rail and retired /market and /projects
 * deep links dispatch here, and the session window's tab host fulfills them.
 * The latest request stays pending until a session host consumes it.
 */
export function WorkspaceMainTabsProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<WorkspaceMainTabRequest | null>(null);
  const [activeMainTab, setActiveMainTab] = useState<WorkspaceMainTabKind | null>(null);
  const sequence = useRef(0);
  const api = useMemo<WorkspaceMainTabsApi>(
    () => ({
      openMarket: (category, seed) =>
        setRequest({
          id: ++sequence.current,
          kind: 'market',
          ...(category && isMarketCategory(category) ? { category } : {}),
          ...(seed !== undefined ? { seed } : {})
        }),
      openProject: (projectId, tab) =>
        setRequest({
          id: ++sequence.current,
          kind: 'project-details',
          ...(projectId ? { projectId } : {}),
          ...(tab ? { tab } : {})
        }),
      openMaterials: (section) =>
        setRequest({
          id: ++sequence.current,
          kind: 'materials',
          ...(section && isMaterialSection(section) ? { section } : {})
        }),
      openSettings: (address) =>
        setRequest({
          id: ++sequence.current,
          kind: 'settings',
          ...(address ? { address } : {})
        }),
      openKee: (view) =>
        setRequest({
          id: ++sequence.current,
          kind: 'kee',
          ...(view ? { view } : {})
        })
    }),
    []
  );
  return (
    <WorkspaceMainTabRequestContext.Provider value={request}>
      <WorkspaceActiveMainTabRegistryContext.Provider value={setActiveMainTab}>
        <WorkspaceActiveMainTabContext.Provider value={activeMainTab}>
          <WorkspaceMainTabsContext.Provider value={api}>
            {children}
          </WorkspaceMainTabsContext.Provider>
        </WorkspaceActiveMainTabContext.Provider>
      </WorkspaceActiveMainTabRegistryContext.Provider>
    </WorkspaceMainTabRequestContext.Provider>
  );
}

/** What a session host contributes: its live tab list and the tab write path. */
export interface WorkspaceMainTabHostWorkspace {
  tabs: SessionTab[];
  open: (tab: SessionTab) => void;
  patchTab: (key: string, patch: (tab: SessionTab) => SessionTab) => void;
  close: (key: string) => void;
  /** Derived read: this surface's selected main-tab kind, or null. */
  activeMainTab?: WorkspaceMainTabKind | null;
  /** False for a hidden retained surface: it never registers its main tab. */
  foreground?: boolean;
  /** The host's session id: only the KeeBot home session hosts the kee main tab. */
  sessionId?: string;
}

/**
 * The session page fulfills workspace main-tab open requests as its own main
 * tabs: opening focuses the existing tab, a repeat open updates it in place.
 */
export function useWorkspaceMainTabHost(workspace: WorkspaceMainTabHostWorkspace) {
  const request = useContext(WorkspaceMainTabRequestContext);
  const registerActiveMainTab = useContext(WorkspaceActiveMainTabRegistryContext);
  const keeHomeSessionId = useKeeHomeSession().homeSessionId;
  const keeHomeSessionIdRef = useRef(keeHomeSessionId);
  keeHomeSessionIdRef.current = keeHomeSessionId;
  const { activeMainTab, foreground } = workspace;
  const latest = useRef(workspace);
  latest.current = workspace;
  // Rail highlight channel, independent of the request flow: only the
  // foreground surface registers (hidden surfaces' effects are torn down by
  // Activity and re-run on return), so the last writer is the visible one.
  useEffect(() => {
    if (foreground === false) return;
    registerActiveMainTab(activeMainTab ?? null);
  }, [activeMainTab, foreground, registerActiveMainTab]);
  useEffect(() => {
    if (!request) return;
    // The kee request runs on its own effect: only the home session host
    // fulfills it, and it must re-trigger when the home session becomes
    // current (the rail and deep links land there with the request pending).
    if (request.kind === 'kee') return;
    if (request.kind === 'market') {
      const existing = latest.current.tabs.find(
        (tab): tab is Extract<WorkspaceMainTab, { kind: 'market' }> => tab.kind === 'market'
      );
      const requested =
        request.category && isMarketCategory(request.category) ? request.category : undefined;
      // A request newer than the tab's applied version steers the category; a
      // replay of the same pending request (remount/host re-entry) keeps the
      // category the user last chose in the tab.
      const applied = requested !== undefined && request.id > (existing?.categoryVersion ?? 0);
      latest.current.open({
        key: MARKET_TAB_KEY,
        kind: 'market',
        title: interfaceCopy('能力市场'),
        category: applied ? requested : (existing?.category ?? MARKET_CATEGORY_DEFAULT),
        categoryVersion: applied ? request.id : (existing?.categoryVersion ?? 0),
        // The seed is only a deep link's remount trigger; a plain reopen drops it.
        ...(request.seed ? { seed: request.seed } : {})
      });
      return;
    }
    if (request.kind === 'materials') {
      const existing = latest.current.tabs.find(
        (tab): tab is Extract<WorkspaceMainTab, { kind: 'materials' }> => tab.kind === 'materials'
      );
      latest.current.open({
        key: MATERIALS_TAB_KEY,
        kind: 'materials',
        title: interfaceCopy('资料'),
        section:
          request.section && isMaterialSection(request.section)
            ? request.section
            : (existing?.section ?? MATERIALS_SECTION_DEFAULT)
      });
      return;
    }
    if (request.kind === 'settings') {
      // The existing tab is replaced in place, so a repeat open (e.g. 模型配置
      // while the tab already shows 常规) re-seeds the address and the embedded
      // router remounts highlighting the requested sub-section. A bare open
      // keeps the tab's current address instead of resetting the section.
      const existing = latest.current.tabs.find(
        (tab): tab is Extract<WorkspaceMainTab, { kind: 'settings' }> => tab.kind === 'settings'
      );
      latest.current.open({
        key: SETTINGS_TAB_KEY,
        kind: 'settings',
        title: interfaceCopy('设置'),
        ...(request.address
          ? { address: request.address }
          : existing?.address
            ? { address: existing.address }
            : {})
      });
      return;
    }
    const existing = latest.current.tabs.find(
      (tab): tab is Extract<WorkspaceMainTab, { kind: 'project-details' }> =>
        tab.kind === 'project-details'
    );
    const projectId = request.projectId ?? existing?.projectId;
    latest.current.open({
      key: PROJECT_DETAILS_TAB_KEY,
      kind: 'project-details',
      title: interfaceCopy('项目详情'),
      ...(projectId ? { projectId } : {}),
      // An explicit project restarts on its sessions view; a bare tab request
      // moves the project already mounted in the tab.
      tab: request.projectId
        ? (request.tab ?? 'sessions')
        : (request.tab ?? existing?.tab ?? 'sessions')
    });
  }, [request]);
  // The kee request runs on its own effect, resident to the home session
  // window: any other session's host leaves it untouched, and it re-triggers
  // when the home session becomes current (the rail and deep links land there
  // with the request still pending). The request is consumed once — a later
  // return to the home session must not resurrect a tab the user closed.
  const keeRequest = request !== null && request.kind === 'kee' ? request : null;
  const consumedKeeRequest = useRef(-1);
  const hostSessionId = workspace.sessionId;
  useEffect(() => {
    if (!keeRequest || consumedKeeRequest.current === keeRequest.id) return;
    const homeSessionId = keeHomeSessionIdRef.current;
    if (!homeSessionId || hostSessionId !== homeSessionId) return;
    consumedKeeRequest.current = keeRequest.id;
    const existing = latest.current.tabs.find(
      (tab): tab is Extract<WorkspaceMainTab, { kind: 'kee' }> => tab.kind === 'kee'
    );
    // An explicit sub-tab request (deep link, chip, rail) replaces in place;
    // a bare open keeps the sub-tab the user last chose in the tab.
    const view =
      keeRequest.view && isKeePanelView(keeRequest.view)
        ? keeRequest.view
        : (existing?.view ?? KEE_VIEW_DEFAULT);
    latest.current.open({
      key: KEE_TAB_KEY,
      kind: 'kee',
      title: interfaceCopy('KeeBot'),
      view
    });
  }, [keeRequest, hostSessionId]);
}

/** Project details reuse the same content body as the retired /projects page. */
export function MainTabProjectDetails({
  projectId,
  tab,
  onTabChange,
  onUnavailable
}: {
  projectId: string;
  tab: string;
  onTabChange: (tab: string) => void;
  onUnavailable: () => void;
}) {
  const { user } = useAuth();
  const contribution = useProjectContribution(projectId, authSubjectId(user));
  const ProjectDetails = projectDetails?.ProjectDetails;
  if (!ProjectDetails) return <UnavailableSurface />;
  return (
    <ProjectDetails
      projectId={projectId}
      embedded
      tab={tab}
      onTabChange={onTabChange}
      contribution={contribution}
      onUnavailable={onUnavailable}
    />
  );
}

/**
 * The market catalog runs on its own private router: /market links inside the
 * tab stay in the tab instead of steering the conversation route. The seed
 * (from a ?market= deep link) is the only external remount trigger.
 *
 * React Router forbids a <Router> inside another <Router>; the guard reads
 * only UNSAFE_LocationContext (useInRouterContext), so nulling that one
 * context for this subtree composes the private router. Re-check on
 * react-router upgrades (pinned 7.18.2).
 */
/** The router guard only tests context presence (`!= null`), not its value. */
const OUTSIDE_ROUTER = null as unknown as ComponentProps<typeof UNSAFE_LocationContext>['value'];

function MainTabMarket({
  category,
  categoryVersion = 0,
  seed,
  onCategoryChange
}: {
  category: string;
  categoryVersion?: number;
  seed?: string;
  onCategoryChange: (category: string) => void;
}) {
  return (
    <UNSAFE_LocationContext.Provider value={OUTSIDE_ROUTER}>
      <MemoryRouter
        key={seed ?? ''}
        initialEntries={[`/market/${category}${seed ? '?' + seed : ''}`]}
      >
        <CapabilitiesPage embedded />
        <MarketCategorySync
          category={category}
          categoryVersion={categoryVersion}
          onCategoryChange={onCategoryChange}
        />
      </MemoryRouter>
    </UNSAFE_LocationContext.Provider>
  );
}

/** Keeps the tab's category state and the tab's private router in step. */
function MarketCategorySync({
  category,
  categoryVersion,
  onCategoryChange
}: {
  category: string;
  categoryVersion: number;
  onCategoryChange: (category: string) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const current = capabilitySection(location.pathname)?.key;
  const reported = useRef<string | undefined>(current);
  const appliedVersion = useRef(categoryVersion);
  useEffect(() => {
    if (current && current !== reported.current) {
      reported.current = current;
      onCategoryChange(current);
    }
  }, [current, onCategoryChange]);
  // The category prop lags one render behind the tab's own navigation. Only an
  // explicitly versioned request may steer the router; an unversioned echo of
  // a previous report must not navigate the tab back and forth.
  useEffect(() => {
    if (categoryVersion === appliedVersion.current) return;
    appliedVersion.current = categoryVersion;
    if (current && current !== category) navigate(`/market/${category}`, { replace: true });
  }, [category, categoryVersion, current, navigate]);
  return null;
}

/**
 * One session main tab body: the market catalog, the project details for the
 * tab's project (an empty state until a project is chosen in the sidebar), or
 * the materials surface with its in-tab section strip.
 */
export function WorkspaceMainTabView({
  tab,
  onCategoryChange,
  onDetailsTabChange,
  onMaterialsSectionChange,
  onKeeViewChange,
  onUnavailable
}: {
  tab: WorkspaceMainTab;
  onCategoryChange: (category: string) => void;
  onDetailsTabChange: (tab: string) => void;
  onMaterialsSectionChange: (section: string) => void;
  onKeeViewChange: (view: string) => void;
  onUnavailable: () => void;
}) {
  return (
    <Suspense fallback={<ContentState layout="fill" busy title={interfaceCopy('正在读取…')} />}>
      {tab.kind === 'settings' ? (
        <MainTabSettings address={tab.address} />
      ) : tab.kind === 'kee' ? (
        <MainTabKee view={tab.view ?? KEE_VIEW_DEFAULT} onViewChange={onKeeViewChange} />
      ) : tab.kind === 'market' ? (
        <MainTabMarket
          category={tab.category}
          categoryVersion={tab.categoryVersion}
          seed={tab.seed}
          onCategoryChange={onCategoryChange}
        />
      ) : tab.kind === 'materials' ? (
        <MainTabMaterials
          section={tab.section ?? MATERIALS_SECTION_DEFAULT}
          onSectionChange={onMaterialsSectionChange}
        />
      ) : !tab.projectId ? (
        <ContentState
          layout="fill"
          title={interfaceCopy('在会话侧栏选择项目')}
          description={interfaceCopy('项目与其会话、文件、记忆都在侧栏的项目列表里。')}
        />
      ) : (
        <MainTabProjectDetails
          key={tab.projectId}
          projectId={tab.projectId}
          tab={tab.tab ?? 'sessions'}
          onTabChange={onDetailsTabChange}
          onUnavailable={onUnavailable}
        />
      )}
    </Suspense>
  );
}
