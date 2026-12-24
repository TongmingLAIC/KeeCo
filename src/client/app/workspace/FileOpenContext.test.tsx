import type { DesktopFileDelivery, DesktopFileRecord } from '@keeco/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { FileOpenProvider, fileEntryKey } from '../../shared/pluginUI/fileNavigation';
import { filePreviewPresentation } from './FilePreviewContent';
import { PersonalFilesBrowser } from './PersonalFilesBrowser';
import { useFileCatalogSync } from './useFileCatalogSync';
import type { FileEntry } from './FileEntries';
const { read, request } = vi.hoisted(() => ({ read: vi.fn(), request: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiQuery: read, apiRequest: request }));
vi.mock('../session/sessionApi', () => ({ listSessions: async () => ({ sessions: [] }) }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: null }) }));
const entry: FileEntry = {
  id: 'server-document',
  kind: 'document',
  name: '方案.md',
  mediaType: 'text/markdown',
  preview: '# 方案',
  sizeBytes: 12,
  version: 1,
  updatedAt: ''
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('opens a file from the existing personal filesystem through the host, preserving its canonical identity', async () => {
  read.mockResolvedValue({ directoriesReady: true, ancestors: [], hasMore: false, data: [entry] });
  const open = vi.fn(() => true);
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <FileOpenProvider openFile={open}>
          <PersonalFilesBrowser compact />
        </FileOpenProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  fireEvent.doubleClick(await screen.findByRole('button', { name: /方案.md/ }));
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(entry));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
});

it('opens and reveals a catalog attachment through the desktop host', async () => {
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  const attachment: FileEntry = {
    ...entry,
    id: 'attachment-id',
    kind: 'attachment',
    name: 'export.pdf'
  };
  request.mockResolvedValue({ result: 'revealed' });
  read.mockResolvedValue({
    directoriesReady: true,
    nativeOpen: true,
    ancestors: [],
    hasMore: false,
    data: [attachment]
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <PersonalFilesBrowser compact />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const file = await screen.findByRole('button', { name: /export.pdf/ });
  fireEvent.contextMenu(file);
  fireEvent.click(await screen.findByRole('menuitem', { name: '在系统文件管理器中显示' }));
  expect(request).toHaveBeenLastCalledWith('/api/v1/files/open-native', {
    body: { kind: 'attachment', id: attachment.id, reveal: true }
  });
  fireEvent.contextMenu(file);
  fireEvent.click(await screen.findByRole('menuitem', { name: '用本机应用打开' }));
  expect(request).toHaveBeenLastCalledWith('/api/v1/files/open-native', {
    body: { kind: 'attachment', id: attachment.id, reveal: false }
  });
});

async function openDesktopFileMenu(
  platform: 'macos' | 'windows' | 'linux',
  {
    actions = ['open', 'reveal', 'share', 'export'],
    history = []
  }: { actions?: DesktopFileDelivery['action'][]; history?: DesktopFileRecord[] } = {}
) {
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  read.mockImplementation(async (url: string) => {
    if (url === '/api/v1/files/native-history') return { items: history };
    if (url !== '/api/v1/files') throw new Error('Unexpected file query ' + url);
    return {
      directoriesReady: true,
      nativeOpen: true,
      nativeDelivery: { platform, actions },
      ancestors: [],
      hasMore: false,
      data: [entry]
    };
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <PersonalFilesBrowser compact />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const file = await screen.findByRole('button', { name: /方案.md/ });
  fireEvent.contextMenu(file);
  return file;
}

it.each([
  ['macos', '通过系统分享…', '已打开分享菜单，发送结果未知'],
  ['linux', '以邮件附件分享…', '已打开邮件草稿，发送结果未知']
] as const)(
  'hands a file to the %s share target without claiming delivery',
  async (platform, label, notice) => {
    request.mockResolvedValue({ result: 'opened', callId: 'share-call' });
    await openDesktopFileMenu(platform);
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/v1/files/open-native', {
      body: { kind: entry.kind, id: entry.id, action: 'share' }
    });
  }
);

it('reveals the file in Finder and reports cancellation of Save a Copy', async () => {
  request
    .mockResolvedValueOnce({ result: 'revealed', callId: 'reveal-call' })
    .mockResolvedValueOnce({ result: 'cancelled', callId: 'export-call' });
  const file = await openDesktopFileMenu('macos');
  fireEvent.click(await screen.findByRole('menuitem', { name: '在访达中显示' }));
  expect(await screen.findByText('已定位')).toBeTruthy();
  expect(request).toHaveBeenNthCalledWith(1, '/api/v1/files/open-native', {
    body: { kind: entry.kind, id: entry.id, reveal: true }
  });
  fireEvent.contextMenu(file);
  fireEvent.click(await screen.findByRole('menuitem', { name: '另存副本…' }));
  expect(await screen.findByText('已取消')).toBeTruthy();
  expect(request).toHaveBeenNthCalledWith(2, '/api/v1/files/open-native', {
    body: { kind: entry.kind, id: entry.id, action: 'export' }
  });
});

it('offers File Explorer but omits sharing when Windows only offers file operations', async () => {
  await openDesktopFileMenu('windows', { actions: ['open', 'reveal', 'export'] });
  expect(await screen.findByRole('menuitem', { name: '在文件资源管理器中显示' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: '另存副本…' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: /分享/ })).toBeNull();
});

it('loads history for the selected file and expands the exact plugin installation and call', async () => {
  const record: DesktopFileRecord = {
    at: '2026-05-14T11:22:33.000Z',
    platform: 'macos',
    installationId: 'bba858e7-327d-4d1c-898f-9951374d339a',
    callId: '87ca882e-2a90-4a3a-95bd-761618ae8f6e',
    packageKey: '@keeco/plugins/macos-share',
    packageVersion: '1.0.0',
    operation: 'file.share',
    permission: 'files.read',
    status: 'opened'
  };
  await openDesktopFileMenu('macos', { history: [record] });
  const history = await screen.findByRole('menuitem', { name: '本机操作记录' });
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(history);
  const summary = await screen.findByText('查看详情');
  expect(read).toHaveBeenCalledWith(
    '/api/v1/files/native-history',
    expect.objectContaining({
      query: { kind: entry.kind, id: entry.id }
    })
  );
  const details = summary.closest('details')!;
  expect(screen.getByText('已打开分享菜单，发送结果未知')).toBeTruthy();
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(details.textContent).toContain(record.packageKey);
  expect(details.textContent).toContain(record.packageVersion);
  expect(details.textContent).toContain(record.permission);
  expect(details.textContent).toContain(record.installationId);
  expect(details.textContent).toContain(record.callId);
  fireEvent.click(screen.getByText('收起详情'));
  expect(details.open).toBe(false);
  expect(request).not.toHaveBeenCalled();
});

it('rechecks the mobile directory on resume without polling and refreshes a revoked listing', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.useFakeTimers();
  const refresh = vi.fn();
  read.mockRejectedValueOnce({ status: 403 });
  const { unmount } = renderHook(() => useFileCatalogSync('before', refresh));
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(read).not.toHaveBeenCalled();
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.focus(window);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

it('refreshes the open artifact directory after the local index changes', async () => {
  let version = 'before';
  read.mockImplementation(async (url: string) => {
    if (url === '/api/v1/files/version') return { version };
    return {
      directoriesReady: true,
      syncVersion: version,
      ancestors: [],
      hasMore: false,
      data: [version === 'before' ? entry : { ...entry, name: 'Finder 已改名.md' }]
    };
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <PersonalFilesBrowser compact />
      </QueryClientProvider>
    </MemoryRouter>
  );
  expect(await screen.findByRole('button', { name: /方案.md/ })).toBeTruthy();
  version = 'after';
  fireEvent.focus(window);
  expect(await screen.findByRole('button', { name: /Finder 已改名.md/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /方案.md/ })).toBeNull();
});

it('uses one identity for a document across Files and conversation while keeping attachments distinct', () => {
  expect(fileEntryKey(entry)).toBe('document:server-document');
  expect(fileEntryKey({ kind: 'attachment', id: entry.id })).toBe('attachment:server-document');
  expect(filePreviewPresentation(entry)).toMatchObject({
    inlineSource: false,
    editor: true,
    opensDocument: true
  });
  expect(
    filePreviewPresentation({ ...entry, name: '方案.docx', preview: undefined })
  ).toMatchObject({ editor: true });
  expect(
    filePreviewPresentation({
      ...entry,
      kind: 'attachment',
      name: '方案.pdf',
      mediaType: 'application/pdf'
    })
  ).toMatchObject({ editor: true, kind: 'pdf' });
  expect(
    filePreviewPresentation({
      ...entry,
      kind: 'attachment',
      name: 'page.html',
      mediaType: 'text/html'
    })
  ).toMatchObject({ editor: true, kind: 'html' });
});
