import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { FileCatalogClipboardProvider } from './FileCatalogClipboard';
import { FileCatalogDragProvider } from './FileCatalogDrag';
import { ContentState } from '@keeco/components/basic/ContentState';
import { personalFileHref, recentFile, useMaterialHistory } from './MaterialsNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { EditorTabMenu } from '@keeco/components/advanced/EditorTabStrip';
import { approvedTabCloses } from './workspaceTabActions';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import {
  FileBrowserNavigation,
  FileOpenProvider,
  fileEntryKey
} from '../../shared/pluginUI/fileNavigation';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { apiQuery } from '@keeco/shared/api';
import { FileSystemToolbarContext } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarContext';
import type { FileSection } from './materialSections';
import { fileAccessFailure, type FileEntry } from './FileEntries';
import { WorkspaceTabs } from './WorkspaceTabs';
import { FilePreviewFailure, FilePreviewTab } from './FilePreviewTab';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import { useWorkspaceGuards } from './useWorkspaceGuards';
import { DocumentNavigationGuard } from '@keeco/components/advanced/DocumentNavigationGuard';
import { FileEditingProvider } from '@keeco/components/advanced/FileEditingState';
import {
  DesktopWindowContext,
  useDesktopWindow
} from '@keeco/components/advanced/DesktopWindowContext';
import './FilesWorkbench.css';

/** The Files application and conversation share the same tab host and file surfaces. */
export function FilesWorkbench({
  children,
  directoryTab
}: {
  children: ReactNode;
  directoryTab?: { id: FileSection; title: string; navigationKey?: string | undefined } | undefined;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const tabs = useWorkspaceTabs(
    `${user?.tenantId}:${user?.id}:files`,
    Boolean(user),
    undefined,
    false
  );
  const { open, closeMany, hide } = tabs;
  const guards = useWorkspaceGuards();
  const desktop = useDesktopWindow();
  const compact = useMobileForm();
  const tablet = useTabletForm();
  const split = tablet && directoryTab?.id === 'self' && Boolean(tabs.active);
  const tabId = useId();
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const browseTab =
    directoryTab && !compact && (!directoryTab.navigationKey || tabs.tabs.length > 0)
      ? {
          ...directoryTab,
          tabId,
          panelId: `${tabId}-panel`,
          toolbar: (
            <div
              className="files-directory-toolbar"
              data-pending={toolbar === null || undefined}
              ref={setToolbar}
            />
          )
        }
      : undefined;
  const directory = directoryTab?.navigationKey ?? directoryTab?.id;
  const previousDirectory = useRef(directory);
  useLayoutEffect(() => {
    if (directory === previousDirectory.current) return;
    previousDirectory.current = directory;
    hide();
  }, [directory, hide]);
  const history = useMaterialHistory();
  const remember = history?.remember;
  const forget = history?.forget;
  const browser = useRef<HTMLDivElement>(null);
  const origin = useRef<{
    trigger: HTMLElement | null;
    area: HTMLElement | null;
    top: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!origin.current) return;
    if (tabs.active) {
      if (!compact) origin.current.trigger?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const { trigger, area, top } = origin.current;
    if (area?.isConnected) area.scrollTop = top;
    if (trigger?.isConnected && !document.activeElement?.closest('[role="tablist"]'))
      trigger.focus({ preventScroll: true });
    origin.current = null;
  }, [tabs.active, compact]);
  const openFile = useCallback(
    (entry: FileEntry) => {
      if (entry.kind === 'folder') return false;
      const area = browser.current?.querySelector<HTMLElement>('.file-system-content') ?? null;
      const trigger =
        document.activeElement instanceof HTMLElement &&
        browser.current?.contains(document.activeElement)
          ? document.activeElement
          : null;
      origin.current = { trigger, area, top: area?.scrollTop ?? 0 };
      open({ key: fileEntryKey(entry), kind: 'file', title: entry.name, entry });
      return true;
    },
    [open]
  );
  const closeFiles = async (keys: string[]) => {
    const approved = await approvedTabCloses(
      keys,
      (key) => tabs.isCurrent() && guards.canClose(key)
    );
    if (!tabs.isCurrent()) return false;
    closeMany(approved);
    return approved.length === keys.length;
  };
  const closeFile = (key: string) => closeFiles([key]);
  const reopen = () => {
    if (tabs.lastClosed) tabs.restoreClosed(tabs.lastClosed);
  };
  const activeTab = tabs.tabs.find((tab) => tab.key === tabs.active);
  const activeEntry = activeTab?.kind === 'file' ? activeTab.entry : undefined;
  const { updateFileEntry, isCurrent } = tabs;
  const [attempt, setAttempt] = useState(0);
  const [access, setAccess] = useState<{
    visit: object;
    error?: string;
    failure?: ReturnType<typeof fileAccessFailure>;
  }>();
  const accessKey = activeEntry ? fileEntryKey(activeEntry) : '';
  const visit = useMemo(() => ({}), [accessKey, attempt]);
  const [verified, setVerified] = useState<ReadonlySet<string>>(new Set());
  const invalidate = useCallback(
    (entry: FileEntry) => {
      forget?.(entry);
      setVerified((previous) => {
        const next = new Set(previous);
        next.delete(fileEntryKey(entry));
        return next;
      });
    },
    [forget]
  );
  useEffect(() => {
    setAccess(undefined);
    if (!activeEntry || activeEntry.kind === 'folder') return;
    const controller = new AbortController();
    void apiQuery<FileEntry>('/api/v1/files/entry', {
      query: { kind: activeEntry.kind, id: activeEntry.id },
      signal: controller.signal
    })
      .then((entry) => {
        if (controller.signal.aborted || !isCurrent()) return;
        if (fileEntryKey(entry) !== accessKey)
          throw new Error(interfaceCopy('来源返回的文件不匹配'));
        updateFileEntry(entry);
        remember?.(recentFile(personalFileHref(entry), entry));
        setVerified((previous) => new Set(previous).add(accessKey));
        setAccess({ visit });
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || !isCurrent()) return;
        const failure = fileAccessFailure(reason);
        if (failure) invalidate(activeEntry);
        setAccess({
          visit,
          failure,
          error:
            failure === 'denied'
              ? interfaceCopy('没有此文件的读取权限')
              : reason instanceof Error
                ? reason.message
                : interfaceCopy('文件暂时无法读取')
        });
      });
    return () => controller.abort();
  }, [visit, accessKey, updateFileEntry, isCurrent, remember, invalidate]);
  function renderFile(tab: SessionTab, actionsContainer: HTMLElement | null) {
    if (tab.kind !== 'file') return null;
    const active = tab.key === tabs.active;
    const checked = access?.visit === visit;
    const failed = active && checked && Boolean(access?.error);
    return (
      <>
        {failed && (
          <FilePreviewFailure denied={access?.failure === 'denied'} message={access?.error ?? ''}>
            {!access?.failure && (
              <ControlButton onClick={() => setAttempt((n) => n + 1)}>
                {interfaceCopy('重试文件预览')}
              </ControlButton>
            )}
            <ControlButton onClick={tabs.hide}>{interfaceCopy('返回列表')}</ControlButton>
          </FilePreviewFailure>
        )}
        {active && !checked && (
          <ContentState
            layout="fill"
            loadingSize={40}
            busy
            title={interfaceCopy('正在读取文件…')}
          />
        )}
        {verified.has(tab.key) && (
          <div className="material-file-reader" hidden={active && (!checked || failed)}>
            <FilePreviewTab
              entry={tab.entry}
              actionsContainer={active && checked && !failed ? actionsContainer : null}
              registerGuard={guards.register}
              onReturn={tabs.hide}
              onClose={() => closeFile(tab.key)}
            />
          </div>
        )}
      </>
    );
  }
  return (
    <FileEditingProvider draftScope={user ? `${user.tenantId}:${user.id}:files` : undefined}>
      <FileCatalogClipboardProvider key={JSON.stringify([user?.tenantId, user?.id])}>
        <FileOpenProvider openFile={openFile}>
          <FileBrowserNavigation.Provider
            value={{
              showDirectory: tabs.hide,
              activeFile: activeTab?.kind === 'file' ? activeTab.entry : undefined,
              beforeMutation: async (entry) =>
                entry?.kind === 'folder'
                  ? guards.canLeave()
                  : entry
                    ? guards.canClose(fileEntryKey(entry))
                    : true,
              afterMutation: async () => {
                await Promise.all(
                  tabs.tabs.map(async (tab) => {
                    if (tab.kind !== 'file' || tab.entry.kind === 'folder') return;
                    try {
                      const entry = await apiQuery<FileEntry>('/api/v1/files/entry', {
                        query: { kind: tab.entry.kind, id: tab.entry.id }
                      });
                      if (tabs.isCurrent()) tabs.updateFileEntry(entry);
                    } catch (reason) {
                      if (tabs.isCurrent() && fileAccessFailure(reason)) {
                        invalidate(tab.entry);
                        tabs.closeMany([tab.key]);
                      }
                    }
                  })
                );
              }
            }}
          >
            <FileCatalogDragProvider>
              <DocumentNavigationGuard active={tabs.tabs.length > 0} canLeave={guards.canLeave} />
              <div
                className="files-workbench"
                data-directory-tab={Boolean(browseTab)}
                data-split={split || undefined}
                onKeyDown={(event) => {
                  if (
                    !compact &&
                    (event.ctrlKey || event.metaKey) &&
                    event.shiftKey &&
                    event.key.toLowerCase() === 't' &&
                    tabs.lastClosed
                  ) {
                    event.preventDefault();
                    reopen();
                  }
                }}
              >
                <div
                  className="files-workbench-content"
                  key={`content:${user?.tenantId}:${user?.id}`}
                >
                  <WorkspaceTabs
                    {...tabs}
                    directoryTab={browseTab}
                    onSelect={tabs.select}
                    onReorder={tabs.reorder}
                    onReopen={tabs.lastClosed ? reopen : undefined}
                    onClose={closeFile}
                    onCloseMany={closeFiles}
                    onOpen={tabs.hide}
                    onHide={tabs.hide}
                    hideLabel={interfaceCopy('返回文件列表')}
                    documentPane={null}
                    renderTab={renderFile}
                  />
                  <EditorTabMenu
                    disabled={compact || !tabs.lastClosed}
                    trigger={['contextMenu']}
                    menu={{
                      items: tabs.lastClosed
                        ? [
                            {
                              key: 'reopen',
                              label: interfaceCopy('重新打开已关闭的标签页'),
                              onClick: reopen
                            }
                          ]
                        : []
                    }}
                  >
                    <div
                      ref={browser}
                      className="files-workbench-browser"
                      id={browseTab?.panelId}
                      role={browseTab ? 'tabpanel' : undefined}
                      aria-labelledby={browseTab?.tabId}
                      hidden={!compact && !split && Boolean(tabs.active)}
                    >
                      <DesktopWindowContext.Provider
                        value={
                          desktop && tabs.active ? { ...desktop, titlebarElement: null } : desktop
                        }
                      >
                        <FileSystemToolbarContext.Provider value={browseTab ? toolbar : undefined}>
                          {children}
                        </FileSystemToolbarContext.Provider>
                      </DesktopWindowContext.Provider>
                    </div>
                  </EditorTabMenu>
                </div>
              </div>
            </FileCatalogDragProvider>
          </FileBrowserNavigation.Provider>
        </FileOpenProvider>
      </FileCatalogClipboardProvider>
    </FileEditingProvider>
  );
}
