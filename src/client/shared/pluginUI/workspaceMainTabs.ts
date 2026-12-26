import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';

/** The five session-window main tabs the retired surfaces land in. */
export type WorkspaceMainTabKind = 'market' | 'project-details' | 'materials' | 'settings' | 'kee';

export type WorkspaceMainTabRequest =
  | { id: number; kind: 'market'; category?: string; seed?: string }
  | { id: number; kind: 'project-details'; projectId?: string; tab?: string }
  | { id: number; kind: 'materials'; section?: string }
  | { id: number; kind: 'settings'; address?: string }
  | { id: number; kind: 'kee'; view?: string };

export interface WorkspaceMainTabsApi {
  /** Deep ?market= links and the rail button open the market main tab. */
  openMarket: (category?: string, seed?: string) => void;
  /** The retired /projects surface opens the project details main tab. */
  openProject: (projectId?: string, tab?: string) => void;
  /** The rail 资料 entry and retired /files-family deep links open the materials main tab. */
  openMaterials: (section?: string) => void;
  /** Retired /settings-family routes land on the settings main tab, seeded with the address. */
  openSettings: (address?: string) => void;
  /** The rail Kee entry and retired /kee deep links open the KeeBot main tab. */
  openKee: (view?: string) => void;
}

const WorkspaceMainTabsContext = createContext<WorkspaceMainTabsApi | undefined>(undefined);
const WorkspaceMainTabRequestContext = createContext<WorkspaceMainTabRequest | null>(null);
const WorkspaceActiveMainTabContext = createContext<WorkspaceMainTabKind | null>(null);
const WorkspaceActiveMainTabRegistryContext = createContext<
  (kind: WorkspaceMainTabKind | null) => void
>(() => {});

/** Absent outside the unified workspace: standalone hosts keep their own surfaces. */
export function useWorkspaceMainTabs() {
  return useContext(WorkspaceMainTabsContext);
}

/** The foreground session surface's selected main tab, for the rail highlight. */
export function useWorkspaceActiveMainTab() {
  return useContext(WorkspaceActiveMainTabContext);
}

export {
  WorkspaceMainTabsContext,
  WorkspaceMainTabRequestContext,
  WorkspaceActiveMainTabContext,
  WorkspaceActiveMainTabRegistryContext
};

/**
 * Module boundary: plugin modules reach the session window's main-tab host
 * only through this sink — the host's provider fills the contexts in.
 */

/**
 * Shared default provider: the same request state machine as the session
 * window's host provider, without the host's category/section whitelists.
 * Plugin surfaces and their tests mount this; DesktopWorkspace keeps the
 * host-filtered provider.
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
          ...(category ? { category } : {}),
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
          ...(section ? { section } : {})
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
  return createElement(
    WorkspaceMainTabRequestContext.Provider,
    { value: request },
    createElement(
      WorkspaceActiveMainTabRegistryContext.Provider,
      { value: setActiveMainTab },
      createElement(
        WorkspaceActiveMainTabContext.Provider,
        { value: activeMainTab },
        createElement(WorkspaceMainTabsContext.Provider, { value: api }, children)
      )
    )
  );
}
