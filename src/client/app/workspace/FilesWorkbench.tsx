import { FileCatalogClipboardProvider } from './FileCatalogClipboard';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { personalFileHref, useMaterialHistory } from './MaterialsNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { EditorTabMenu } from '@keeco/components/advanced';
import { approvedTabCloses } from './workspaceTabActions';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  useCallback,
  useEffect,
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
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { apiQuery } from '@keeco/shared/api';
import { FileNavigationRail } from '@keeco/components/advanced/fileExplorer/FileNavigationRail';
import type { FileEntry } from './FileEntries';
import { WorkspaceTabs } from './WorkspaceTabs';
import { FilePreviewFailure, FilePreviewTab } from './FilePreviewTab';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import { useWorkspaceGuards } from './useWorkspaceGuards';
import { DocumentNavigationGuard } from '@keeco/plugins/documents/client/DocumentNavigationGuard';
import { FileEditingProvider } from '@keeco/plugins/documents/client/FileEditingState';
import {
  DesktopWindowContext,
  useDesktopWindow
} from '@keeco/components/advanced/DesktopWindowContext';
import '@keeco/plugins/projects/client/workspace/WorkspaceFiles.css';

/** The Files application and conversation share the same tab host and file surfaces. */
export function FilesWorkbench({
  children,
  navigation
}: {
  children: ReactNode;
  navigation?: ReactNode;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const tabs = useWorkspaceTabs(
    `${user?.tenantId}:${user?.id}:files`,
    Boolean(user),
    undefined,
    false
  );
  const { open, closeMany } = tabs;
  const guards = useWorkspaceGuards();
  const desktop = useDesktopWindow();
  const compact = useCompactViewport();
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
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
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
    denied?: boolean;
  }>();
  const accessKey = activeEntry ? fileEntryKey(activeEntry) : '';
  const visit = useMemo(() => ({}), [accessKey, attempt]);
  const [verified, setVerified] = useState<ReadonlySet<string>>(new Set());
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
        remember?.({ href: personalFileHref(entry), name: entry.name });
        setVerified((previous) => new Set(previous).add(accessKey));
        setAccess({ visit });
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || !isCurrent()) return;
        const denied =
          reason &&
          typeof reason === 'object' &&
          'status' in reason &&
          [401, 403].includes(Number(reason.status));
        if (denied) {
          forget?.(personalFileHref(activeEntry));
          setVerified((previous) => {
            const next = new Set(previous);
            next.delete(accessKey);
            return next;
          });
        }
        setAccess({
          visit,
          denied: Boolean(denied),
          error: denied
            ? interfaceCopy('没有此文件的读取权限')
            : reason instanceof Error
              ? reason.message
              : interfaceCopy('文件暂时无法读取')
        });
      });
    return () => controller.abort();
  }, [visit, accessKey, updateFileEntry, isCurrent, remember, forget]);
  function renderFile(tab: SessionTab, actionsContainer: HTMLElement | null) {
    if (tab.kind !== 'file') return null;
    const active = tab.key === tabs.active;
    const checked = access?.visit === visit;
    const failed = active && checked && Boolean(access?.error);
    return (
      <>
        {failed && (
          <FilePreviewFailure denied={access?.denied} message={access?.error ?? ''}>
            {!access?.denied && (
              <ControlButton onClick={() => setAttempt((n) => n + 1)}>
                {interfaceCopy('重试文件预览')}
              </ControlButton>
            )}
            <ControlButton onClick={tabs.hide}>{interfaceCopy('返回列表')}</ControlButton>
          </FilePreviewFailure>
        )}
        {active && !checked && (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在读取文件…')}
          </StatusNotice>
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
                      // Only an authoritative disappearance closes a tab; network errors retain it.
                      if (
                        tabs.isCurrent() &&
                        reason &&
                        typeof reason === 'object' &&
                        'status' in reason &&
                        reason.status === 404
                      )
                        tabs.closeMany([tab.key]);
                    }
                  })
                );
              }
            }}
          >
            <DocumentNavigationGuard active={tabs.tabs.length > 0} canLeave={guards.canLeave} />
            <div
              className={`files-workbench${navigation ? ' files-workbench-with-navigation' : ''}`}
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
              {navigation && (
                <FileNavigationRail
                  key={`navigation:${user?.tenantId}:${user?.id}`}
                  defaultCollapsed
                >
                  {navigation}
                </FileNavigationRail>
              )}
              <div
                className="files-workbench-content"
                key={`content:${user?.tenantId}:${user?.id}`}
              >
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
                    hidden={!compact && Boolean(tabs.active)}
                  >
                    <DesktopWindowContext.Provider
                      value={
                        desktop && tabs.active ? { ...desktop, titlebarElement: null } : desktop
                      }
                    >
                      {children}
                    </DesktopWindowContext.Provider>
                  </div>
                </EditorTabMenu>
                <WorkspaceTabs
                  {...tabs}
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
              </div>
            </div>
          </FileBrowserNavigation.Provider>
        </FileOpenProvider>
      </FileCatalogClipboardProvider>
    </FileEditingProvider>
  );
}
