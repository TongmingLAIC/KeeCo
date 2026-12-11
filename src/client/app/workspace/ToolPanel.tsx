import { ContentState, Drawer, IconButton, SplitHandle } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { useMeetingAgendaProject } from '@keeco/plugins/agenda/client';
import { ChevronDown, PanelRight, PanelRightClose, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { ProjectDetails } from '../session/ProjectViews';
import './ToolPanel.css';

export type ToolPanelTabKind = 'projects' | 'market';

const TOOL_PANEL_WIDTH_KEY = 'keeco.session.toolpanel-width';
const TOOL_PANEL_OPEN_KEY = 'keeco.session.toolpanel-open';
const TOOL_PANEL_TABS_KEY = 'keeco.session.toolpanel-tabs';
const TOOL_PANEL_WIDTH_MIN = 260;
const TOOL_PANEL_WIDTH_MAX = 520;
/** The conversation keeps at least this much of the host width. */
const TOOL_PANEL_WIDTH_MAIN_RESERVE = 480;
/** Share of the viewport used until the reader drags the panel. */
const TOOL_PANEL_WIDTH_RATIO = 0.24;
const TOOL_PANEL_WIDTH_PREFERRED_CAP = 420;
const TOOL_PANEL_WIDTH_DEFAULT = 360;

interface ToolPanelTabs {
  tabs: ToolPanelTabKind[];
  active: ToolPanelTabKind | null;
  projectId?: string;
  projectTab: string;
}

function storedWidth() {
  try {
    const raw = localStorage.getItem(TOOL_PANEL_WIDTH_KEY);
    if (raw == null || raw === '') return null;
    const value = Number(raw);
    if (!Number.isFinite(value)) return null;
    return Math.round(
      Math.min(TOOL_PANEL_WIDTH_MAX, Math.max(TOOL_PANEL_WIDTH_MIN, value))
    );
  } catch {
    return null;
  }
}

function preferredWidth(viewportWidth: number) {
  const span = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0;
  return Math.min(
    TOOL_PANEL_WIDTH_PREFERRED_CAP,
    Math.max(TOOL_PANEL_WIDTH_MIN, Math.round(span * TOOL_PANEL_WIDTH_RATIO))
  );
}

function storedOpen() {
  try {
    return localStorage.getItem(TOOL_PANEL_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function storedTabs(): ToolPanelTabs {
  try {
    const raw = localStorage.getItem(TOOL_PANEL_TABS_KEY);
    if (!raw) return { tabs: [], active: null, projectTab: 'sessions' };
    const parsed = JSON.parse(raw) as Partial<ToolPanelTabs>;
    const tabs = (Array.isArray(parsed.tabs) ? parsed.tabs : []).filter((tab): tab is ToolPanelTabKind => tab === 'projects' || tab === 'market');
    return {
      tabs,
      active: tabs.includes(parsed.active as ToolPanelTabKind)
        ? (parsed.active as ToolPanelTabKind)
        : (tabs[tabs.length - 1] ?? null),
      projectId: typeof parsed.projectId === 'string' && parsed.projectId ? parsed.projectId : undefined,
      projectTab:
        typeof parsed.projectTab === 'string' && parsed.projectTab
          ? parsed.projectTab
          : 'sessions'
    };
  } catch {
    return { tabs: [], active: null, projectTab: 'sessions' };
  }
}

function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode and disabled storage still keep the state for this visit.
  }
}

export interface ToolPanelApi extends ToolPanelTabs {
  open: boolean;
  width: number;
  setOpen: (open: boolean) => void;
  setWidth: (width: number) => void;
  /** Return to the viewport ratio and forget the stored drag override. */
  resetWidth: () => void;
  selectTab: (kind: ToolPanelTabKind) => void;
  closeTab: (kind: ToolPanelTabKind) => void;
  openProjects: (projectId?: string, tab?: string) => void;
  openMarket: () => void;
  setProjectTab: (tab: string) => void;
}

const ToolPanelContext = createContext<ToolPanelApi | undefined>(undefined);

/** Absent outside the unified workspace: callers keep their window deep links. */
export function useToolPanel() {
  return useContext(ToolPanelContext);
}

export function ToolPanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpenState] = useState(storedOpen);
  const [width, setWidthState] = useState(
    () =>
      storedWidth() ??
      preferredWidth(typeof window === 'undefined' ? 0 : window.innerWidth)
  );
  const [panelTabs, setPanelTabs] = useState<ToolPanelTabs>(storedTabs);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    persist(TOOL_PANEL_OPEN_KEY, next ? '1' : '0');
  }, []);
  const setWidth = useCallback((next: number) => {
    const value = Math.round(
      Math.min(TOOL_PANEL_WIDTH_MAX, Math.max(TOOL_PANEL_WIDTH_MIN, next))
    );
    setWidthState(value);
    persist(TOOL_PANEL_WIDTH_KEY, String(value));
  }, []);
  const resetWidth = useCallback(() => {
    try {
      localStorage.removeItem(TOOL_PANEL_WIDTH_KEY);
    } catch {
      // The panel still returns to the ratio for this visit.
    }
    setWidthState(preferredWidth(window.innerWidth));
  }, []);
  const openProjects = useCallback(
    (projectId?: string, tab?: string) => {
      setPanelTabs((current) => ({
        tabs: current.tabs.includes('projects')
          ? current.tabs
          : [...current.tabs, 'projects'],
        active: 'projects',
        projectId: projectId ?? current.projectId,
        projectTab: projectId ? (tab ?? 'sessions') : (tab ?? current.projectTab)
      }));
      setOpen(true);
    },
    [setOpen]
  );
  const openMarket = useCallback(() => {
    setPanelTabs((current) => ({
      ...current,
      tabs: current.tabs.includes('market') ? current.tabs : [...current.tabs, 'market'],
      active: 'market'
    }));
    setOpen(true);
  }, [setOpen]);
  const selectTab = useCallback((kind: ToolPanelTabKind) => {
    setPanelTabs((current) => ({ ...current, active: kind }));
  }, []);
  const setProjectTab = useCallback((tab: string) => {
    setPanelTabs((current) => ({ ...current, projectTab: tab }));
  }, []);
  const closeTab = useCallback(
    (kind: ToolPanelTabKind) => {
      const rest = panelTabs.tabs.filter((tab) => tab !== kind);
      setPanelTabs((current) => ({
        ...current,
        tabs: current.tabs.filter((tab) => tab !== kind),
        active:
          current.active === kind ? (rest[rest.length - 1] ?? null) : current.active
      }));
      if (!rest.length) setOpen(false);
    },
    [panelTabs.tabs, setOpen]
  );
  const value = useMemo<ToolPanelApi>(
    () => ({
      ...panelTabs,
      open,
      width,
      setOpen,
      setWidth,
      resetWidth,
      selectTab,
      closeTab,
      openProjects,
      openMarket,
      setProjectTab
    }),
    [panelTabs, open, width, setOpen, setWidth, resetWidth, selectTab, closeTab, openProjects, openMarket, setProjectTab]
  );
  return <ToolPanelContext.Provider value={value}>{children}</ToolPanelContext.Provider>;
}

/** Project details reuse the same content body as the retired /projects page. */
function ToolPanelProjectDetails({
  projectId,
  tab,
  onTabChange
}: {
  projectId: string;
  tab: string;
  onTabChange: (tab: string) => void;
}) {
  const { user } = useAuth();
  const contribution = useMeetingAgendaProject(projectId, authSubjectId(user));
  return (
    <ProjectDetails
      projectId={projectId}
      embedded
      tab={tab}
      onTabChange={onTabChange}
      contribution={contribution}
    />
  );
}

/**
 * Dock tool panel on the right of the unified workspace. The conversation
 * surface stays mounted; the dock only narrows it. Main tabs (project
 * details, capability market) live here and can stay open side by side.
 */
export function ToolPanel() {
  useInterfaceLanguage();
  const panel = useToolPanel();
  const compact = useCompactViewport();
  const viewId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const maxWidth = useCallback(() => {
    const hostWidth = panelRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
    if (!hostWidth || hostWidth < TOOL_PANEL_WIDTH_MIN + TOOL_PANEL_WIDTH_MAIN_RESERVE)
      return TOOL_PANEL_WIDTH_MAX;
    return Math.min(
      TOOL_PANEL_WIDTH_MAX,
      Math.max(TOOL_PANEL_WIDTH_MIN, hostWidth - TOOL_PANEL_WIDTH_MAIN_RESERVE)
    );
  }, []);
  const labels: Record<ToolPanelTabKind, string> = {
    projects: interfaceCopy('项目详情'),
    market: interfaceCopy('能力市场')
  };
  if (!panel) return null;
  const { tabs, active, projectId, projectTab } = panel;
  const shown = panel.open && tabs.length > 0 ? (active ?? tabs[tabs.length - 1]) : null;
  const projectBody = projectId ? (
    <ToolPanelProjectDetails
      key={projectId}
      projectId={projectId}
      tab={projectTab}
      onTabChange={panel.setProjectTab}
    />
  ) : (
    <ContentState
      layout="fill"
      title={interfaceCopy('在会话侧栏选择项目')}
      description={interfaceCopy('项目与其会话、文件、记忆都在侧栏的项目列表里。')}
    />
  );
  const marketBody = (
    <section data-placeholder aria-label={interfaceCopy('能力市场')}>
      <ContentState
        layout="fill"
        title={interfaceCopy('能力市场')}
        description={interfaceCopy('能力市场即将进入工具面板。')}
      />
    </section>
  );
  const body =
    shown === 'projects' ? projectBody : shown === 'market' ? marketBody : null;
  const items = tabs.map((kind) => ({ key: kind, label: labels[kind] }));
  if (compact)
    return (
      <Drawer
        placement="bottom"
        bodyLayout="canvas"
        open={Boolean(shown)}
        onClose={() => panel.setOpen(false)}
        forceRender
        rootClassName="workspace-tool-panel-sheet"
        title={<span>{shown ? labels[shown] : ''}</span>}
        closable={false}
        extra={
          <Button
            htmlType="button"
            className="workspace-reader-return"
            onClick={() => panel.setOpen(false)}
          >
            <ChevronDown size={18} aria-hidden />
            {interfaceCopy('返回会话')}
          </Button>
        }
      >
        <div className="workspace-tool-panel-content">{body}</div>
      </Drawer>
    );
  const emptyBody = (
    <ContentState
      layout="fill"
      title={interfaceCopy('工具面板')}
      description={interfaceCopy('打开一个主标签开始使用。')}
      actions={
        <>
          <Button htmlType="button" onClick={() => panel.openProjects()}>
            {interfaceCopy('项目详情')}
          </Button>
          <Button htmlType="button" onClick={() => panel.openMarket()}>
            {interfaceCopy('能力市场')}
          </Button>
        </>
      }
    />
  );
  return (
    <aside
      ref={panelRef}
      className="workspace-tool-panel"
      aria-label={interfaceCopy('工具面板')}
      data-open={panel.open ? true : undefined}
      data-resizing={resizing || undefined}
      style={panel.open ? { width: panel.width, flexBasis: panel.width } : undefined}
    >
      {panel.open ? (
        <>
          <SplitHandle
            edge="left"
            active={resizing}
            aria-label={interfaceCopy('调整工具面板宽度')}
            aria-valuemin={TOOL_PANEL_WIDTH_MIN}
            aria-valuemax={TOOL_PANEL_WIDTH_MAX}
            aria-valuenow={panel.width}
            title={interfaceCopy('拖动调整宽度；双击恢复默认比例')}
            onDoubleClick={() => panel.resetWidth()}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 80 : 24;
              // The panel sits on the right: ArrowLeft widens it.
              const next =
                event.key === 'ArrowLeft'
                  ? panel.width + step
                  : event.key === 'ArrowRight'
                    ? panel.width - step
                    : event.key === 'Home'
                      ? TOOL_PANEL_WIDTH_MIN
                      : event.key === 'End'
                        ? maxWidth()
                        : undefined;
              if (next === undefined) return;
              event.preventDefault();
              panel.setWidth(next);
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              drag.current = {
                x: event.clientX,
                width: panelRef.current?.getBoundingClientRect().width || panel.width
              };
              setResizing(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!drag.current) return;
              panel.setWidth(drag.current.width - (event.clientX - drag.current.x));
            }}
            onPointerUp={(event) => {
              drag.current = null;
              setResizing(false);
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => {
              drag.current = null;
              setResizing(false);
            }}
            onLostPointerCapture={() => {
              drag.current = null;
              setResizing(false);
            }}
          />
          <div className="workspace-tool-panel-body">
            <header className="workspace-tool-panel-head">
              {tabs.length > 0 ? (
                <ViewTabs
                  id={viewId}
                  label={interfaceCopy('工具面板')}
                  panelId={`${viewId}-panel`}
                  value={shown!}
                  onChange={panel.selectTab}
                  items={items}
                />
              ) : null}
              <span className="workspace-tool-panel-spacer" aria-hidden />
              {shown ? (
                <IconButton
                  label={interfaceCopy('关闭{{v0}}', { v0: labels[shown] })}
                  icon={<X size={16} aria-hidden />}
                  onClick={() => panel.closeTab(shown)}
                />
              ) : null}
              <IconButton
                label={interfaceCopy('收起工具面板')}
                icon={<PanelRightClose size={17} aria-hidden />}
                onClick={() => panel.setOpen(false)}
              />
            </header>
            <div
              className="workspace-tool-panel-content"
              role="tabpanel"
              id={`${viewId}-panel`}
              aria-labelledby={shown ? `${viewId}-${shown}-tab` : undefined}
              tabIndex={-1}
            >
              {tabs.length > 0 ? body : emptyBody}
            </div>
          </div>
        </>
      ) : (
        <button
          type="button"
          className="workspace-tool-panel-reopen"
          aria-label={interfaceCopy('展开工具面板')}
          aria-expanded={false}
          onClick={() => panel.setOpen(true)}
        >
          <PanelRight size={15} aria-hidden />
        </button>
      )}
    </aside>
  );
}
