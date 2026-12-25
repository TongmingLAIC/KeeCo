import { MobileFileReader } from './MobileFileReader';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { useRetainedPortal } from '../../shared/hooks/useRetainedPortal';
import { Button } from '@keeco/components/basic/Controls';
import { parseBrowserUrl } from '@keeco/shared/browserAddress';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { FileEditingTab, useDirtyFileTabs } from '@keeco/plugins/documents/client/FileEditingState';
import {
  OfficeViewActive,
  OfficeViewRestoreFocus
} from '@keeco/plugins/documents/client/officeViewState';
import { useTabReorder } from './useTabReorder';
import {
  canCloseWorkspaceTab,
  tabCloseMenu,
  tabCloseTargets,
  type TabCloseAction
} from './workspaceTabActions';
import { EditorActionBar } from '@keeco/components/advanced/EditorActionBar';
import {
  EditorTab,
  EditorTabAction,
  EditorTabHeader,
  EditorTabList,
  EditorTabMenu
} from '@keeco/components/advanced/EditorTabStrip';
import { Drawer, NameAvatar, SplitHandle } from '@keeco/components/basic';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  AppWindow,
  ChevronDown,
  X,
  NotebookPen,
  Globe,
  Monitor,
  FileDiff,
  FolderTree,
  Package,
  FileText,
  GitBranch,
  GitPullRequest,
  Maximize2,
  Minimize2,
  Plus,
  Settings,
  Target,
  Users,
  ListTree,
  PanelRightClose,
  PanelRightOpen,
  TerminalSquare,
  Ellipsis,
  Store,
  FolderKanban,
  LibraryBig,
  Bot
} from 'lucide-react';
import type { OfficePreviewResize } from '@keeco/plugins/documents/client/OfficePreview';
import { mainPanelTabKinds, type SessionTab, type SessionTool } from './useWorkspaceTabs';
import '../session/SessionTabs.css';
import { WorkspaceNewTabButton, type WorkspaceCapabilityItem } from './WorkspaceNewTabButton';
import { workspaceTabFileName, workspaceTabFileType } from './workspaceTabFileType';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { workspaceTabLabel } from './workspaceTabLabel';
import { WorkspaceTabVisibility } from './WorkspaceTabVisibility';
import { workspaceResourceContribution } from './WorkspaceResourceContributions';
import { workspaceResourcePolicy } from './workspaceResourceRegistry';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';

const toolIcons = {
  changes: FileDiff,
  goals: Target,
  participants: Users,
  collaboration: ListTree,
  fork: GitBranch,
  interaction: AppWindow,
  browser: Globe,
  computer: Monitor
};

/* The collapsed pill shows each tab's strip identity icon. */
function collapsedTabIcon(tab: SessionTab) {
  if (tab.kind === 'resource')
    return workspaceResourceContribution(tab.provider)?.Icon ?? AppWindow;
  if (tab.kind in toolIcons) return toolIcons[tab.kind as SessionTool];
  switch (tab.kind) {
    case 'plugin':
      return AppWindow;
    case 'whiteboard':
      return NotebookPen;
    case 'interaction-resource':
      return tab.resourceKind === 'browser' ? Globe : Monitor;
    case 'repository-review':
    case 'repository-comparison':
      return GitPullRequest;
    case 'project-environment':
      return Package;
    case 'project-files':
    case 'editor-container':
      return FolderTree;
    case 'market':
      return Store;
    case 'project-details':
      return FolderKanban;
    case 'materials':
      return LibraryBig;
    case 'kee':
      return Bot;
    case 'settings':
      return Settings;
    case 'browser-container':
      return Globe;
    case 'terminal-container':
      return TerminalSquare;
    default:
      return FileText;
  }
}
export function WorkspaceTabs({
  scopeToken,
  tabs,
  active,
  full,
  resize,
  subTabs,
  onSelect,
  onPin,
  onRename,
  onClose,
  onCloseMany,
  onOpen,
  onReopen,
  onReorder,
  onHide,
  onRestore,
  onEmptyFocus,
  onNew,
  onNewResource,
  onToggleFull,
  renderTab,
  documentPane,
  documentTabKey,
  directoryTab,
  hideLabel,
  capabilities,
  onOpenCapability
}: {
  scopeToken?: object;
  tabs: SessionTab[];
  active: string | null;
  full: boolean;
  resize?: OfficePreviewResize;
  /** Nested container tabs; only their dirty preview pinning rides on the strip. */
  subTabs?: SessionTab[];
  onSelect: (key: string) => void | boolean | Promise<void | boolean>;
  onPin?: (key: string) => void;
  onRename?: (key: string, title: string) => Promise<void>;
  onClose: (key: string) => void | boolean | Promise<void | boolean>;
  onCloseMany?: (keys: string[]) => void | boolean | Promise<void | boolean>;
  onOpen?: () => void;
  onReopen?: () => void;
  onReorder?: (key: string, target: string, after: boolean) => void;
  onHide: () => void;
  /** Collapsed-rail restore: brings back the last viewed tab instead of hiding. */
  onRestore?: () => void;
  onEmptyFocus?: () => void;
  onNew?: (full?: boolean) => void;
  onNewResource?: (kind: 'browser' | 'computer') => void;
  onToggleFull?: () => void;
  renderTab: (tab: SessionTab, actionsContainer: HTMLElement | null) => ReactNode;
  documentPane: ReactNode | ((actionsContainer: HTMLElement | null) => ReactNode);
  documentTabKey?: string;
  directoryTab?: { title: string; tabId: string; panelId: string; toolbar: ReactNode };
  hideLabel?: string;
  /** Declared main-tab capabilities for the "+" popup; the session tool panel supplies them. */
  capabilities?: readonly WorkspaceCapabilityItem[];
  onOpenCapability?: (key: string) => void;
}) {
  useInterfaceLanguage();
  const id = useId();
  const compact = useMobileForm();
  const retained = useRetainedPortal();
  const selected = tabs.find((tab) => tab.key === active);
  const canAddTab = !tabs.some((tab) => tab.kind === 'start');
  // The start guide is a function state, not a strip tab: the "+" button at the
  // strip's end opens it, so it never renders as (or competes with) a real tab.
  const stripTabs = tabs.filter((tab) => tab.kind !== 'start');
  // 收起 ≠ 销毁：桌面收起后标签条留在读屏树里（slim rail），键盘仍可切回；
  // 无任何标签或窄屏 compact 仍整体隐藏。
  const collapsedRail = !compact && !active && stripTabs.length > 0;
  const railFocusKey = collapsedRail ? stripTabs[0]?.key : undefined;
  const stripIndex = new Map<string, number>();
  {
    let index = 0;
    for (const tab of stripTabs) stripIndex.set(tab.key, index++);
  }
  const tabList = useRef<HTMLDivElement>(null);
  const dirtyTabs = useDirtyFileTabs();
  useEffect(() => {
    for (const tab of [...tabs, ...(subTabs ?? [])])
      if (tab.kind === 'project-file' && tab.preview && dirtyTabs.has(tab.key)) onPin?.(tab.key);
  }, [tabs, subTabs, dirtyTabs, onPin]);
  const sorting = useTabReorder(tabList, onReorder, scopeToken, Boolean(active) && !compact);
  const closing = useRef<{ scopeToken?: object } | null>(null);
  const closedFocus = useRef<string | null>(null);
  const keyboardSelection = useRef(0);
  const [keyboardTarget, setKeyboardTarget] = useState<string>();
  useEffect(() => {
    closing.current = null;
    closedFocus.current = null;
    keyboardSelection.current += 1;
    setKeyboardTarget(undefined);
    return () => {
      keyboardSelection.current += 1;
    };
  }, [scopeToken]);
  const tabKeys = tabs.map((tab) => tab.key).join('\n');
  useEffect(() => {
    const list = tabList.current;
    if (!list) return;
    const reveal = () => {
      if (!sorting.draggingKey)
        list
          .querySelector<HTMLElement>('[aria-selected="true"]')
          ?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reveal);
    observer?.observe(list);
    return () => observer?.disconnect();
  }, [active, full, resize?.width, tabKeys, sorting.draggingKey, compact]);
  useEffect(() => {
    if (closedFocus.current && !tabs.some((tab) => tab.key === closedFocus.current)) {
      // A delayed close must not steal focus from a different editor or the conversation.
      if (
        document.activeElement === document.body ||
        tabList.current?.contains(document.activeElement)
      ) {
        const next = tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]');
        if (next) next.focus();
        else if (!tabs.length) onEmptyFocus?.();
      }
      closedFocus.current = null;
    }
  }, [tabs, onEmptyFocus]);
  const close = async (key: string, action: TabCloseAction = 'close') => {
    if (closing.current?.scopeToken === scopeToken && closing.current) return;
    const keys = tabCloseTargets(tabs, key, action);
    if (!keys.length) return;
    const request = { scopeToken };
    closing.current = request;
    closedFocus.current = tabList.current?.contains(document.activeElement) ? key : null;
    try {
      if (onCloseMany) await onCloseMany(keys);
      else
        for (const item of keys) {
          if (closing.current !== request || (await onClose(item)) === false) break;
        }
    } finally {
      if (closing.current === request) closing.current = null;
    }
  };
  const [documentActions, setDocumentActions] = useState<HTMLDivElement | null>(null);
  const [fileActions, setFileActions] = useState<Record<string, HTMLDivElement | null>>({});
  const actionRefs = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const documentIndex = tabs.findIndex(
    (tab) => tab.kind === 'document' && tab.key === documentTabKey
  );
  const documentActive = documentIndex >= 0 && active === documentTabKey;
  const readOnly = useFileReadOnlyPresentation();
  const mobileReader = compact && readOnly;
  const panelRole = compact ? 'region' : 'tabpanel';
  useEffect(() => {
    drag.current = null;
    setResizing(false);
  }, [active, full]);
  async function navigateTabs(event: KeyboardEvent<HTMLElement>, key: string) {
    if (
      event.altKey &&
      event.shiftKey &&
      ['ArrowLeft', 'ArrowRight'].includes(event.key) &&
      onReorder
    ) {
      const index = stripTabs.findIndex((tab) => tab.key === key);
      if (index < 0) return;
      event.preventDefault();
      const target = stripTabs[index + (event.key === 'ArrowLeft' ? -1 : 1)];
      if (target) onReorder(key, target.key, event.key === 'ArrowRight');
      return;
    }
    if (event.key === 'Delete' && key !== directoryTab?.tabId) {
      event.preventDefault();
      void close(key);
      return;
    }
    const keys = tabs.map((tab) => tab.key);
    if (directoryTab) keys.unshift(directoryTab.tabId);
    const index = keys.indexOf(key);
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % keys.length
        : event.key === 'ArrowLeft'
          ? (index + keys.length - 1) % keys.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? keys.length - 1
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const origin = event.currentTarget;
    const targetKey = keys[next]!;
    const request = ++keyboardSelection.current;
    setKeyboardTarget(targetKey);
    const toDirectory = targetKey === directoryTab?.tabId;
    if (toDirectory) onHide();
    else if ((await onSelect(targetKey)) === false) return;
    // Do not move focus after a delayed selection if the user has moved elsewhere.
    if (
      keyboardSelection.current !== request ||
      (document.activeElement !== origin &&
        !(!origin.isConnected && document.activeElement === document.body))
    )
      return;
    const target = toDirectory
      ? document.getElementById(targetKey)
      : [...(tabList.current?.querySelectorAll<HTMLElement>('[data-tab-key]') ?? [])]
          .find((element) => element.dataset.tabKey === targetKey)
          ?.querySelector<HTMLElement>('[role="tab"]');
    target?.focus();
  }
  function renderHeader() {
    return (
      <EditorTabHeader>
        <EditorTabList
          ref={tabList}
          aria-label={interfaceCopy(directoryTab ? '文件' : '协作内容')}
          data-dragging={Boolean(sorting.draggingKey)}
        >
          {directoryTab && (
            <EditorTab
              title={directoryTab.title}
              icon={<FileTypeIcon name={directoryTab.title} folder />}
              selected={!active}
              tabProps={{
                id: directoryTab.tabId,
                'aria-controls': directoryTab.panelId,
                tabIndex: active ? -1 : 0,
                onClick: onHide,
                onKeyDown: (event) => void navigateTabs(event, directoryTab.tabId)
              }}
            />
          )}
          {stripTabs.map((tab, index) => {
            const label = workspaceTabLabel(tab, tabs);
            const site =
              tab.kind === 'interaction-resource' &&
              tab.resourceKind === 'browser' &&
              tab.url &&
              /^https?:\/\//i.test(tab.url)
                ? parseBrowserUrl(tab.url)
                : null;
            const fileType = workspaceTabFileType(tab);
            const Icon =
              tab.kind === 'resource'
                ? (workspaceResourceContribution(tab.provider)?.Icon ?? AppWindow)
                : tab.kind in toolIcons
                  ? toolIcons[tab.kind as SessionTool]
                  : tab.kind === 'plugin'
                    ? AppWindow
                    : tab.kind === 'whiteboard'
                      ? NotebookPen
                      : tab.kind === 'interaction-resource'
                        ? tab.resourceKind === 'browser'
                          ? Globe
                          : Monitor
                        : tab.kind === 'repository-review' || tab.kind === 'repository-comparison'
                          ? GitPullRequest
                          : tab.kind === 'project-environment'
                            ? Package
                            : tab.kind === 'project-files'
                              ? FolderTree
                              : tab.kind === 'market'
                                ? Store
                                : tab.kind === 'project-details'
                                  ? FolderKanban
                                  : tab.kind === 'materials'
                                    ? LibraryBig
                                    : tab.kind === 'kee'
                                      ? Bot
                                      : tab.kind === 'settings'
                                        ? Settings
                                        : tab.kind === 'start'
                                          ? Plus
                                          : tab.kind === 'editor-container'
                                            ? FolderTree
                                            : tab.kind === 'browser-container'
                                              ? Globe
                                              : tab.kind === 'terminal-container'
                                                ? TerminalSquare
                                                : FileText;
            return (
              <EditorTabMenu
                key={tab.key}
                trigger={['contextMenu']}
                menu={{
                  items: [
                    ...(onNew && canAddTab
                      ? [{ key: 'new', label: interfaceCopy('新建标签页') }]
                      : []),
                    ...(onOpen ? [{ key: 'open', label: interfaceCopy('打开文件…') }] : []),
                    ...(onReopen
                      ? [{ key: 'reopen', label: interfaceCopy('重新打开已关闭的标签页') }]
                      : []),
                    ...(onPin && tab.kind === 'project-file' && tab.preview
                      ? [{ key: 'pin-preview', label: interfaceCopy('保留此标签页') }]
                      : []),
                    ...tabCloseMenu(tabs, tab.key)
                  ],
                  onClick: ({ key }) =>
                    key === 'new'
                      ? onNew?.()
                      : key === 'reopen'
                        ? onReopen?.()
                        : key === 'pin-preview'
                          ? onPin?.(tab.key)
                          : key === 'open'
                            ? onOpen?.()
                            : void close(tab.key, key as TabCloseAction)
                }}
              >
                <EditorTab
                  title={label.label}
                  description={site ? `${label.description} · ${site.host}` : label.description}
                  dirty={dirtyTabs.has(tab.key)}
                  onRename={
                    onRename &&
                    tab.kind === 'resource' &&
                    workspaceResourcePolicy(tab.provider)?.rename
                      ? (title) => onRename(tab.key, title)
                      : undefined
                  }
                  data-tab-key={tab.key}
                  data-preview={(tab.kind === 'project-file' && tab.preview) || undefined}
                  data-dragging={sorting.draggingKey === tab.key || undefined}
                  data-file-type={fileType}
                  data-drop={
                    sorting.indicator?.key === tab.key
                      ? sorting.indicator.after
                        ? 'after'
                        : 'before'
                      : undefined
                  }
                  {...sorting.handlers(tab.key)}
                  onClickCapture={(event) => {
                    if (event.detail > 0 && sorting.suppressClick.current) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                  icon={
                    tab.kind === 'document' ||
                    tab.kind === 'file' ||
                    tab.kind === 'project-file' ||
                    tab.kind === 'artifact' ? (
                      <FileTypeIcon name={workspaceTabFileName(tab)} />
                    ) : site ? (
                      <NameAvatar
                        className="workspace-site-icon"
                        fullText={site.hostname.replace(/^www\./i, '')}
                        size={20}
                        title={site.host}
                        aria-hidden
                      />
                    ) : (
                      <Icon size={15} />
                    )
                  }
                  selected={active === tab.key}
                  onClose={
                    canCloseWorkspaceTab(tabs, tab.key) ? () => void close(tab.key) : undefined
                  }
                  tabProps={{
                    id: `${id}-tab-${index}`,
                    'aria-controls': `${id}-panel-${index}`,
                    // 收起 rail 里没有选中标签：首标签保留 Tab 停留点。
                    tabIndex: active === tab.key || tab.key === railFocusKey ? 0 : -1,
                    onClick: () => {
                      void onSelect(tab.key);
                    },
                    onDoubleClick: () => onPin?.(tab.key),
                    onKeyDown: (event) => void navigateTabs(event, tab.key)
                  }}
                />
              </EditorTabMenu>
            );
          })}
        </EditorTabList>
        {(onNew || tabs.length > 0 || (directoryTab ? onReopen : onOpen)) && (
          <WorkspaceNewTabButton
            // The "+" button is a permanent strip-tail function button, never a
            // tab; clicking while the guide is open refocuses the guide.
            onNew={capabilities?.length ? undefined : onNew}
            onNewResource={onNewResource}
            showMenu
            onOpen={onOpen}
            onReopen={onReopen}
            dirtyTabs={dirtyTabs}
            allTabs={tabs}
            onClose={active ? (action) => void close(active, action) : undefined}
            tabs={stripTabs.map((tab) => ({
              ...tab,
              title: workspaceTabLabel(tab, tabs).label
            }))}
            active={active}
            onSelect={onSelect}
            capabilities={capabilities}
            onOpenCapability={onOpenCapability}
          />
        )}
        <span className="workspace-tab-controls-spacer" aria-hidden />
        {onToggleFull && (
          <EditorTabAction
            htmlType="button"
            aria-label={full ? interfaceCopy('恢复左右分栏') : interfaceCopy('展开为完整视图')}
            title={full ? interfaceCopy('恢复左右分栏') : interfaceCopy('完整视图')}
            onClick={onToggleFull}
          >
            {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </EditorTabAction>
        )}
        {(!directoryTab || active) && (
          <EditorTabAction
            htmlType="button"
            aria-label={
              active || directoryTab
                ? (hideLabel ?? interfaceCopy('收起标签页'))
                : interfaceCopy('展开标签页')
            }
            title={
              active || directoryTab
                ? (hideLabel ?? interfaceCopy('收起标签页'))
                : interfaceCopy('展开标签页')
            }
            onClick={active || directoryTab || !onRestore ? onHide : onRestore}
          >
            {active || directoryTab ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
          </EditorTabAction>
        )}
      </EditorTabHeader>
    );
  }
  const content = (
    <aside
      className="sess-tabs"
      aria-label={interfaceCopy(compact ? '工作区' : '工具面板')}
      hidden={!active && !collapsedRail}
      data-collapsed={collapsedRail || undefined}
      data-resizing={resizing}
      onPointerDownCapture={() => setKeyboardTarget(undefined)}
      onKeyDownCapture={(event) => {
        if (
          !(event.metaKey || event.ctrlKey) ||
          event.shiftKey ||
          event.altKey ||
          event.nativeEvent.isComposing ||
          event.key.toLowerCase() !== 'l'
        )
          return;
        const address = event.currentTarget.querySelector<HTMLInputElement>(
          '.sess-tab-panel:not([hidden]) .workspace-browser-location input:enabled'
        );
        if (!address) return;
        event.preventDefault();
        event.stopPropagation();
        address.focus();
        address.select();
      }}
      onKeyDown={(event) => {
        if (
          !compact &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          event.shiftKey &&
          event.key.toLowerCase() === 't' &&
          onReopen
        ) {
          event.preventDefault();
          event.stopPropagation();
          onReopen();
        }
      }}
    >
      {!compact && resize && !full ? (
        <SplitHandle
          aria-label={interfaceCopy('调整对话与标签页宽度')}
          aria-orientation="vertical"
          aria-valuemin={resize.min}
          aria-valuemax={resize.max}
          aria-valuenow={resize.width}
          title={interfaceCopy('拖动调整宽度；双击恢复默认比例')}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            drag.current = { x: event.clientX, width: resize.width };
            setResizing(true);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (drag.current)
              resize.onResize(
                Math.max(
                  resize.min,
                  Math.min(resize.max, drag.current.width - event.clientX + drag.current.x)
                )
              );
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
          onDoubleClick={resize.onReset}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 80 : 24;
            const next =
              event.key === 'ArrowLeft'
                ? resize.width + step
                : event.key === 'ArrowRight'
                  ? resize.width - step
                  : event.key === 'Home'
                    ? resize.min
                    : event.key === 'End'
                      ? resize.max
                      : undefined;
            if (next !== undefined) {
              event.preventDefault();
              resize.onResize(Math.max(resize.min, Math.min(resize.max, next)));
            }
          }}
        />
      ) : null}
      {collapsedRail && (
        <div
          className="workspace-collapse-pill"
          role="toolbar"
          aria-label={interfaceCopy('收起的标签页')}
        >
          {(() => {
            const panelTabs = stripTabs.filter((tab) =>
              (mainPanelTabKinds as readonly string[]).includes(tab.kind)
            );
            const visible = panelTabs.slice(0, 4);
            if (!panelTabs.length)
              return onRestore ? (
                <EditorTabAction
                  htmlType="button"
                  aria-label={interfaceCopy('打开面板')}
                  title={interfaceCopy('打开面板')}
                  onClick={onRestore}
                >
                  <PanelRightOpen size={17} />
                </EditorTabAction>
              ) : null;
            return (
              <>
                {onRestore && (
                  <EditorTabAction
                    htmlType="button"
                    aria-label={interfaceCopy('展开标签页')}
                    title={interfaceCopy('展开标签页')}
                    onClick={onRestore}
                  >
                    <PanelRightOpen size={17} />
                  </EditorTabAction>
                )}
                {visible.map((tab) => {
                  const label = workspaceTabLabel(tab, tabs);
                  const Icon = collapsedTabIcon(tab);
                  return (
                    <EditorTabAction
                      key={tab.key}
                      htmlType="button"
                      aria-label={label.label}
                      title={label.label}
                      onClick={() => void onSelect(tab.key)}
                    >
                      <Icon size={16} />
                    </EditorTabAction>
                  );
                })}
                {panelTabs.length > visible.length && onRestore && (
                  <EditorTabAction
                    htmlType="button"
                    aria-label={interfaceCopy('更多标签页')}
                    title={interfaceCopy('展开标签页')}
                    onClick={onRestore}
                  >
                    <Ellipsis size={16} />
                  </EditorTabAction>
                )}
              </>
            );
          })()}
        </div>
      )}
      {!compact && !directoryTab && !collapsedRail && renderHeader()}
      {!collapsedRail && (
        <div className="sess-tab-workspace">
          <div className="sess-tab-workspace-content">
            {!mobileReader && (
              <EditorActionBar
                ref={setDocumentActions}
                role="toolbar"
                aria-label={interfaceCopy('文档操作')}
                hidden={!documentActive}
              />
            )}
            {tabs
              .filter(
                (tab) =>
                  tab.kind === 'git' ||
                  (!mobileReader &&
                    (tab.kind === 'file' || tab.kind === 'artifact' || tab.kind === 'project-file'))
              )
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
                    hidden={active !== tab.key}
                  />
                );
              })}
            {tabs.map((tab, index) =>
              tab.kind !== 'document' ? (
                <div
                  className="sess-tab-panel"
                  role={panelRole}
                  tabIndex={-1}
                  id={`${id}-panel-${stripIndex.get(tab.key) ?? `x${index}`}`}
                  aria-labelledby={
                    stripIndex.has(tab.key)
                      ? compact
                        ? id + '-title'
                        : `${id}-tab-${stripIndex.get(tab.key)}`
                      : undefined
                  }
                  hidden={active !== tab.key}
                  key={tab.key}
                >
                  {compact && tab.kind === 'start' && active === tab.key && tabs.length > 1 && (
                    <section
                      className="workspace-mobile-open-items"
                      aria-label={interfaceCopy('已打开')}
                    >
                      <h2>{interfaceCopy('已打开')}</h2>
                      {tabs
                        .filter((item) => item.kind !== 'start')
                        .map((item) => {
                          const title = workspaceTabLabel(item, tabs).label;
                          return (
                            <div key={item.key}>
                              <Button type="text" onClick={() => void onSelect(item.key)}>
                                {dirtyTabs.has(item.key)
                                  ? interfaceCopy('{{v0}} · 未保存', { v0: title })
                                  : title}
                              </Button>
                              {canCloseWorkspaceTab(tabs, item.key) && (
                                <Button
                                  type="text"
                                  aria-label={interfaceCopy('关闭{{v0}}', { v0: title })}
                                  onClick={() => void close(item.key)}
                                >
                                  <X size={16} aria-hidden />
                                </Button>
                              )}
                            </div>
                          );
                        })}
                    </section>
                  )}
                  <PageErrorBoundary
                    pageLabel={workspaceTabLabel(tab, tabs).label}
                    loadingSize={tab.kind === 'file' ? 40 : undefined}
                    loadingLabel={tab.kind === 'file' ? interfaceCopy('正在读取文件…') : undefined}
                    resetKey={tab.key}
                    collectLoadFailures={
                      compact ||
                      tab.kind !== 'interaction-resource' ||
                      tab.resourceKind !== 'browser'
                    }
                    // Container panes own their inner sub-panel loading surfaces; the nested
                    // strip must stay reachable (not aria-hidden) while content settles.
                    loadingBoundary={
                      tab.kind !== 'editor-container' &&
                      tab.kind !== 'browser-container' &&
                      tab.kind !== 'terminal-container'
                    }
                  >
                    <FileEditingTab tabKey={tab.key}>
                      <WorkspaceTabVisibility
                        visible={active === tab.key}
                        lazy={tab.kind === 'resource'}
                      >
                        {renderTab(tab, fileActions[tab.key] ?? null)}
                      </WorkspaceTabVisibility>
                    </FileEditingTab>
                  </PageErrorBoundary>
                </div>
              ) : null
            )}
            <div
              className="sess-tab-panel sess-tab-document"
              hidden={!documentActive}
              role={documentIndex >= 0 ? panelRole : undefined}
              id={`${id}-panel-${stripIndex.get(documentTabKey ?? '') ?? `x${documentIndex}`}`}
              aria-labelledby={
                documentIndex < 0 || !stripIndex.has(documentTabKey ?? '')
                  ? undefined
                  : compact
                    ? id + '-title'
                    : `${id}-tab-${stripIndex.get(documentTabKey ?? '')}`
              }
            >
              <OfficeViewActive.Provider value={documentActive}>
                <OfficeViewRestoreFocus.Provider value={keyboardTarget !== documentTabKey}>
                  {typeof documentPane === 'function'
                    ? documentPane(documentActions)
                    : documentPane}
                </OfficeViewRestoreFocus.Provider>
              </OfficeViewActive.Provider>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
  const fileReader =
    selected && ['file', 'project-file', 'artifact', 'document'].includes(selected.kind);
  const title =
    compact && selected
      ? selected.kind === 'start'
        ? interfaceCopy('工具')
        : workspaceTabLabel(selected, tabs).label
      : undefined;
  const heading = <span id={id + '-title'}>{title}</span>;
  const backLabel = hideLabel ?? interfaceCopy('返回会话');
  const slot = <div className="workspace-tabs-slot" ref={retained.mount} />;
  const shell = compact ? (
    <Drawer
      placement={fileReader ? 'right' : 'bottom'}
      overlaySize={fileReader ? 'screen' : 'compact'}
      bodyLayout="canvas"
      open={Boolean(active)}
      onClose={onHide}
      forceRender
      rootClassName="workspace-reader-sheet"
      title={fileReader ? undefined : heading}
      aria-label={fileReader ? title : undefined}
      closable={false}
      extra={
        fileReader ? undefined : (
          <Button htmlType="button" className="workspace-reader-return" onClick={onHide}>
            <ChevronDown size={18} aria-hidden />
            {backLabel}
          </Button>
        )
      }
    >
      {fileReader ? (
        <MobileFileReader title={heading} backLabel={backLabel} onBack={onHide}>
          {slot}
        </MobileFileReader>
      ) : (
        slot
      )}
    </Drawer>
  ) : (
    slot
  );
  return (
    <>
      {directoryTab && !compact && (
        <WindowToolbar className="files-workbench-chrome">
          {renderHeader()}
          {!active && directoryTab.toolbar}
        </WindowToolbar>
      )}
      {shell}
      {retained.render(<ContentLoadingIsolation>{content}</ContentLoadingIsolation>)}
    </>
  );
}
