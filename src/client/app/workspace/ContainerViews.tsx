import {
  EditorActionBar,
  EditorTab,
  EditorTabAction,
  EditorTabHeader,
  EditorTabList
} from '@keeco/components/advanced';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Dropdown, SplitHandle } from '@keeco/components/basic';
import { FileEditingTab } from '@keeco/components/advanced/FileEditingState';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFileTreeContribution } from '@keeco/shared/pluginUI/workspaceFileTree';
import { parseBrowserUrl } from '@keeco/shared/browserAddress';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  AppWindow,
  Globe,
  PanelBottom,
  PanelRightClose,
  PanelRightOpen,
  Plus
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject
} from 'react';
import type { SessionTab } from './useWorkspaceTabs';
import type {
  BrowserContainerLayout,
  EditorContainerLayout,
  TerminalContainerLayout
} from './workspaceTabStorage';
import { useTabReorder } from './useTabReorder';
import {
  WorkspaceResourceLaunchers,
  workspaceResourceContribution
} from './WorkspaceResourceContributions';
import type { WorkspaceResourceTab } from './workspaceResourceRegistry';
import { workspaceTabFileName, workspaceTabFileType } from './workspaceTabFileType';
import { workspaceTabLabel } from './workspaceTabLabel';
import { WorkspaceTabVisibility } from './WorkspaceTabVisibility';
import './ContainerViews.css';

const fileTree = optionalContribution<WorkspaceFileTreeContribution>(
  'workspace.fileTree',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.fileTree.ts',
    { eager: true, import: 'default' }
  )
);
const FileTreeNavigation = fileTree?.Navigation;

const TREE_MIN_WIDTH = 180;
const TREE_MAX_WIDTH = 520;
// Measured: the median repo basename renders ~154px, so this default keeps
// common names whole at shallow depth; a dragged width persists over it.
const TREE_DEFAULT_WIDTH = 240;
const PANEL_MIN_HEIGHT = 120;
const PANEL_MAX_HEIGHT = 600;
const PANEL_DEFAULT_HEIGHT = 220;

// A single sub tab needs no strip; when the strip unmounts after a close, keep
// keyboard focus inside the surviving panel instead of dropping it to <body>.
function useRestoreSingleSubTabFocus(count: number, ref: RefObject<HTMLDivElement | null>) {
  const previous = useRef(count);
  useEffect(() => {
    if (previous.current > 1 && count === 1 && document.activeElement === document.body)
      ref.current?.querySelector<HTMLElement>('.sess-tab-panel:not([hidden])')?.focus();
    previous.current = count;
  }, [count, ref]);
}

/** Subordinate strip below the top bar: drag and close stay inside one container list. */
function ContainerSubTabs({
  tabs,
  activeKey,
  label,
  listRef,
  scopeToken,
  onSelect,
  onClose,
  onReorder,
  extra
}: {
  tabs: SessionTab[];
  activeKey: string | null;
  label: string;
  listRef?: RefObject<HTMLDivElement | null>;
  scopeToken?: object;
  onSelect: (key: string) => void;
  onClose?: (key: string) => void;
  onReorder?: (key: string, target: string, after: boolean) => void;
  extra?: ReactNode;
}) {
  const localRef = useRef<HTMLDivElement>(null);
  const ref = listRef ?? localRef;
  const sorting = useTabReorder(ref, onReorder, scopeToken, tabs.length > 1);
  return (
    <EditorTabHeader className="workspace-container-subtabs">
      <EditorTabList ref={ref} aria-label={label} data-dragging={Boolean(sorting.draggingKey)}>
        {tabs.map((tab) => {
          const site =
            tab.kind === 'interaction-resource' && tab.url && /^https?:\/\//i.test(tab.url)
              ? parseBrowserUrl(tab.url)
              : null;
          const fileType = workspaceTabFileType(tab);
          const Icon =
            tab.kind === 'resource'
              ? (workspaceResourceContribution(tab.provider)?.Icon ?? AppWindow)
              : tab.kind === 'browser' || tab.kind === 'interaction-resource'
                ? Globe
                : AppWindow;
          const labeled = workspaceTabLabel(tab, tabs);
          return (
            <EditorTab
              key={tab.key}
              title={labeled.label}
              description={labeled.description}
              data-tab-key={tab.key}
              data-file-type={fileType}
              data-dragging={sorting.draggingKey === tab.key || undefined}
              data-drop={
                sorting.indicator?.key === tab.key
                  ? sorting.indicator.after
                    ? 'after'
                    : 'before'
                  : undefined
              }
              {...sorting.handlers(tab.key)}
              icon={
                fileType ? (
                  <FileTypeIcon name={workspaceTabFileName(tab)} />
                ) : site ? (
                  undefined
                ) : (
                  <Icon size={15} />
                )
              }
              selected={activeKey === tab.key}
              onClose={onClose ? () => onClose(tab.key) : undefined}
              tabProps={{
                'aria-selected': activeKey === tab.key,
                tabIndex: activeKey === tab.key ? 0 : -1,
                onClick: () => onSelect(tab.key)
              }}
            />
          );
        })}
      </EditorTabList>
      {extra}
    </EditorTabHeader>
  );
}

function keepAlivePanels(
  tabs: SessionTab[],
  activeKey: string | null,
  render: (tab: SessionTab) => ReactNode,
  label: (tab: SessionTab) => string,
  options?: { lazy?: boolean; collectLoadFailures?: boolean }
) {
  return tabs.map((tab) => (
    <div
      key={tab.key}
      className="sess-tab-panel"
      role="tabpanel"
      tabIndex={-1}
      hidden={activeKey !== tab.key}
    >
      <PageErrorBoundary
        pageLabel={label(tab)}
        resetKey={tab.key}
        collectLoadFailures={options?.collectLoadFailures}
      >
        <FileEditingTab tabKey={tab.key}>
          <WorkspaceTabVisibility visible={activeKey === tab.key} lazy={options?.lazy ?? true}>
            {render(tab)}
          </WorkspaceTabVisibility>
        </FileEditingTab>
      </PageErrorBoundary>
    </div>
  ));
}

/** Editor container: nested file strip, right file tree dock, bottom terminal panel. */
export function EditorContainerView({
  container,
  projectId,
  renderTab,
  scopeToken,
  onSelectSub,
  onCloseSub,
  onReorderSub,
  setTree,
  setTerminalPanel,
  onNewFile
}: {
  container: EditorContainerLayout;
  projectId?: string | null;
  renderTab: (tab: SessionTab, actionsContainer: HTMLElement | null) => ReactNode;
  scopeToken?: object;
  onSelectSub: (key: string) => void;
  onCloseSub: (key: string) => void;
  onReorderSub: (key: string, target: string, after: boolean) => void;
  setTree: (patch: { width?: number; collapsed?: boolean }) => void;
  setTerminalPanel: (patch: { open?: boolean; height?: number }) => void;
  onNewFile?: () => void;
}) {
  const terminals = container.terminalPanel;
  const panelVisible = terminals.open && terminals.subTabs.length > 0;
  const terminalActive = terminals.activeSub ?? terminals.subTabs[0]?.key ?? null;
  const contentActive = container.subTabs.some((tab) => tab.key === container.activeSub)
    ? container.activeSub
    : (container.subTabs[0]?.key ?? null);
  const treeAvailable = Boolean(projectId);
  const treeVisible = treeAvailable && !container.tree.collapsed;
  const treeWidth = container.tree.width ?? TREE_DEFAULT_WIDTH;
  const treeDrag = useRef<{ x: number; width: number } | null>(null);
  const panelDrag = useRef<{ y: number; height: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const actionRefs = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const [fileActions, setFileActions] = useState<Record<string, HTMLDivElement | null>>({});
  return (
    <div
      className="workspace-container-view"
      data-container="editor"
      data-resizing={resizing || undefined}
    >
      <ContainerSubTabs
        tabs={container.subTabs}
        activeKey={contentActive}
        label={interfaceCopy('编辑器标签页')}
        scopeToken={scopeToken}
        onSelect={onSelectSub}
        onClose={onCloseSub}
        onReorder={onReorderSub}
        extra={
          <>
            {onNewFile && (
              <EditorTabAction
                htmlType="button"
                aria-label={interfaceCopy('打开文件')}
                title={interfaceCopy('打开文件')}
                onClick={onNewFile}
              >
                <Plus size={18} />
              </EditorTabAction>
            )}
            {/* The strip entry only re-opens a collapsed tree; the collapse control
                lives on the tree seam itself. Wide windows hide this entry by CSS. */}
            {treeAvailable && (
              <EditorTabAction
                htmlType="button"
                className={container.tree.collapsed ? undefined : 'workspace-strip-tree-entry'}
                aria-label={interfaceCopy('显示文件树')}
                title={interfaceCopy('显示文件树')}
                onClick={() => setTree({ collapsed: false })}
              >
                <PanelRightOpen size={15} />
              </EditorTabAction>
            )}
            {terminals.subTabs.length > 0 && (
              <EditorTabAction
                htmlType="button"
                aria-label={
                  panelVisible ? interfaceCopy('收起终端面板') : interfaceCopy('展开终端面板')
                }
                title={
                  panelVisible ? interfaceCopy('收起终端面板') : interfaceCopy('展开终端面板')
                }
                onClick={() => setTerminalPanel({ open: !panelVisible })}
              >
                <PanelBottom size={15} />
              </EditorTabAction>
            )}
          </>
        }
      />
      <div className="workspace-container-body">
        <div className="workspace-container-content">
          {container.subTabs
            .filter((tab) => tab.kind === 'project-file')
            .map((tab) => {
              if (!actionRefs.current.has(tab.key))
                actionRefs.current.set(tab.key, (node) => {
                  setFileActions((current) =>
                    current[tab.key] === node ? current : { ...current, [tab.key]: node }
                  );
                });
              return (
                <EditorActionBar
                  key={tab.key}
                  ref={actionRefs.current.get(tab.key)}
                  role="toolbar"
                  aria-label={interfaceCopy('文件操作')}
                  hidden={contentActive !== tab.key}
                />
              );
            })}
          {keepAlivePanels(
            container.subTabs,
            contentActive,
            (tab) => renderTab(tab, fileActions[tab.key] ?? null),
            (tab) => workspaceTabLabel(tab, container.subTabs).label
          )}
          {container.subTabs.length === 0 && (
            // The kept empty surface of the files main tab: the tree dock stays
            // beside this guide instead of the area silently blanking out. The
            // strip's own 打开文件 action above remains the single open entry.
            <ContentState
              layout="fill"
              title={interfaceCopy('没有打开的文件')}
              description={interfaceCopy('从目录打开文件，它会显示在这里。')}
            />
          )}
        </div>
        {treeVisible && projectId ? (
          // The dock is a positioned wrapper so the width handle hugs the tree's
          // own border; anchored higher it would land on the tool panel's outer
          // split-handle seam and the two handles would fight for one hit area.
          <div className="workspace-container-tree-dock" style={{ width: treeWidth }}>
            <SplitHandle
              aria-label={interfaceCopy('调整文件树宽度')}
              aria-orientation="vertical"
              aria-valuemin={TREE_MIN_WIDTH}
              aria-valuemax={TREE_MAX_WIDTH}
              aria-valuenow={treeWidth}
              title={interfaceCopy('拖动调整文件树宽度')}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                treeDrag.current = { x: event.clientX, width: treeWidth };
                setResizing(true);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!treeDrag.current) return;
                const next = treeDrag.current.width + treeDrag.current.x - event.clientX;
                setTree({ width: Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, next)) });
              }}
              onPointerUp={() => {
                treeDrag.current = null;
                setResizing(false);
              }}
              onPointerCancel={() => {
                treeDrag.current = null;
                setResizing(false);
              }}
              onLostPointerCapture={() => {
                treeDrag.current = null;
                setResizing(false);
              }}
              onKeyDown={(event) => {
                const step = event.shiftKey ? 40 : 16;
                const next =
                  event.key === 'ArrowLeft'
                    ? treeWidth + step
                    : event.key === 'ArrowRight'
                      ? treeWidth - step
                      : event.key === 'Home'
                        ? TREE_MIN_WIDTH
                        : event.key === 'End'
                          ? TREE_MAX_WIDTH
                          : undefined;
                if (next !== undefined) {
                  event.preventDefault();
                  setTree({ width: Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, next)) });
                }
              }}
            />
            <aside className="workspace-container-tree" style={{ width: treeWidth }}>
              {/* Collapse control sits on the dock seam: the tree docks right, so the
                  button hugs its left edge (arrow points right, into the panel). */}
              <EditorTabAction
                className="workspace-tree-seam"
                htmlType="button"
                aria-label={interfaceCopy('隐藏文件树')}
                title={interfaceCopy('隐藏文件树')}
                onClick={() => setTree({ collapsed: true })}
              >
                <PanelRightClose size={15} />
              </EditorTabAction>
              {FileTreeNavigation ? <FileTreeNavigation projectId={projectId} /> : null}
            </aside>
          </div>
        ) : null}
      </div>
      {panelVisible ? (
        <section
          className="workspace-terminal-panel"
          style={{ height: terminals.height ?? PANEL_DEFAULT_HEIGHT }}
        >
          <ContainerSubTabs
            tabs={terminals.subTabs}
            activeKey={terminalActive}
            label={interfaceCopy('终端标签页')}
            scopeToken={scopeToken}
            onSelect={onSelectSub}
            onClose={onCloseSub}
            onReorder={onReorderSub}
            extra={
              <EditorTabAction
                htmlType="button"
                aria-label={interfaceCopy('收起终端面板')}
                title={interfaceCopy('收起终端面板')}
                onClick={() => setTerminalPanel({ open: false })}
              >
                <PanelBottom size={15} />
              </EditorTabAction>
            }
          />
          <div className="workspace-terminal-content">
            {keepAlivePanels(
              terminals.subTabs,
              terminalActive,
              (tab) => renderTab(tab, null),
              (tab) => workspaceTabLabel(tab, terminals.subTabs).label,
              { lazy: true }
            )}
          </div>
          <SplitHandle
            aria-label={interfaceCopy('调整终端面板高度')}
            orientation="horizontal"
            aria-valuemin={PANEL_MIN_HEIGHT}
            aria-valuemax={PANEL_MAX_HEIGHT}
            aria-valuenow={terminals.height ?? PANEL_DEFAULT_HEIGHT}
            title={interfaceCopy('拖动调整终端面板高度')}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              panelDrag.current = {
                y: event.clientY,
                height: terminals.height ?? PANEL_DEFAULT_HEIGHT
              };
              setResizing(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!panelDrag.current) return;
              const next = panelDrag.current.height - event.clientY + panelDrag.current.y;
              setTerminalPanel({
                height: Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, next))
              });
            }}
            onPointerUp={() => {
              panelDrag.current = null;
              setResizing(false);
            }}
            onPointerCancel={() => {
              panelDrag.current = null;
              setResizing(false);
            }}
            onLostPointerCapture={() => {
              panelDrag.current = null;
              setResizing(false);
            }}
          />
        </section>
      ) : null}
    </div>
  );
}

/** Browser container: nested browser page strip with keep-alive pages below. */
export function BrowserContainerView({
  container,
  renderTab,
  scopeToken,
  compact,
  onSelectSub,
  onCloseSub,
  onReorderSub,
  onNewBrowserTab
}: {
  container: BrowserContainerLayout;
  renderTab: (tab: SessionTab, actionsContainer: HTMLElement | null) => ReactNode;
  scopeToken?: object;
  compact: boolean;
  onSelectSub: (key: string) => void;
  onCloseSub: (key: string) => void;
  onReorderSub: (key: string, target: string, after: boolean) => void;
  onNewBrowserTab: () => void;
}) {
  const activeSub = container.activeSub ?? container.subTabs[0]?.key ?? null;
  const contentRef = useRef<HTMLDivElement>(null);
  const showSubTabs = container.subTabs.length !== 1;
  useRestoreSingleSubTabFocus(container.subTabs.length, contentRef);
  return (
    <div className="workspace-container-view" data-container="browser">
      {showSubTabs ? (
        <ContainerSubTabs
          tabs={container.subTabs}
          activeKey={activeSub}
          label={interfaceCopy('浏览器标签页')}
          scopeToken={scopeToken}
          onSelect={onSelectSub}
          onClose={onCloseSub}
          onReorder={onReorderSub}
          extra={
            <EditorTabAction
              htmlType="button"
              aria-label={interfaceCopy('新建浏览器标签页')}
              title={interfaceCopy('新建浏览器标签页')}
              onClick={onNewBrowserTab}
            >
              <Plus size={18} />
            </EditorTabAction>
          }
        />
      ) : null}
      <div className="workspace-container-content" ref={contentRef}>
        {keepAlivePanels(
          container.subTabs,
          activeSub,
          (tab) => renderTab(tab, null),
          (tab) => workspaceTabLabel(tab, container.subTabs).label,
          { collectLoadFailures: compact }
        )}
      </div>
    </div>
  );
}

/** Terminal container: its own sub strip; terminals keep running across tab switches. */
export function TerminalContainerView({
  container,
  sessionId,
  projectId,
  renderTab,
  scopeToken,
  onSelectSub,
  onCloseSub,
  onReorderSub,
  onOpenResource
}: {
  container: TerminalContainerLayout;
  sessionId?: string | null;
  projectId?: string | null;
  renderTab: (tab: SessionTab, actionsContainer: HTMLElement | null) => ReactNode;
  scopeToken?: object;
  onSelectSub: (key: string) => void;
  onCloseSub: (key: string) => void;
  onReorderSub: (key: string, target: string, after: boolean) => void;
  onOpenResource: (tab: WorkspaceResourceTab) => boolean;
}) {
  const [launcherOpen, setLauncherOpen] = useState(false);
  // Dead-tab empty states request creation through the launcher popup instead
  // of duplicating the create call: this popup is the existing create path.
  useEffect(() => {
    const openLauncher = () => setLauncherOpen(true);
    window.addEventListener('keeco:terminal-create', openLauncher);
    return () => window.removeEventListener('keeco:terminal-create', openLauncher);
  }, []);
  const activeSub = container.activeSub ?? container.subTabs[0]?.key ?? null;
  const contentRef = useRef<HTMLDivElement>(null);
  const showSubTabs = container.subTabs.length !== 1;
  useRestoreSingleSubTabFocus(container.subTabs.length, contentRef);
  const target = {
    ...(sessionId ? { sessionId } : {}),
    ...(projectId ? { projectId } : {})
  };
  // The launcher popup is also reached from the strip's "+"; with a single sub
  // tab the strip is hidden, so the popup anchors to an invisible content-corner
  // point instead (the outer "新建标签页" menu still opens it via the event).
  const launcher = (trigger: ReactElement) => (
    <Dropdown
      trigger={['click']}
      placement="bottomRight"
      open={launcherOpen}
      onOpenChange={setLauncherOpen}
      popupRender={() => (
        <div className="workspace-container-launcher">
          <WorkspaceResourceLaunchers
            target={target}
            onOpen={(tab) => {
              const accepted = onOpenResource(tab);
              if (accepted) setLauncherOpen(false);
              return accepted;
            }}
          />
        </div>
      )}
    >
      {trigger}
    </Dropdown>
  );
  return (
    <div className="workspace-container-view" data-container="terminal">
      {showSubTabs ? (
        <ContainerSubTabs
          tabs={container.subTabs}
          activeKey={activeSub}
          label={interfaceCopy('终端标签页')}
          scopeToken={scopeToken}
          onSelect={onSelectSub}
          onClose={onCloseSub}
          onReorder={onReorderSub}
          extra={launcher(
            <EditorTabAction
              htmlType="button"
              aria-label={interfaceCopy('新建终端标签页')}
              title={interfaceCopy('新建终端标签页')}
            >
              <Plus size={18} />
            </EditorTabAction>
          )}
        />
      ) : null}
      <div className="workspace-container-content" ref={contentRef}>
        {!showSubTabs &&
          launcher(<span className="workspace-container-launcher-anchor" aria-hidden />)}
        {keepAlivePanels(
          container.subTabs,
          activeSub,
          (tab) => renderTab(tab, null),
          (tab) => workspaceTabLabel(tab, container.subTabs).label,
          { lazy: true }
        )}
      </div>
    </div>
  );
}
