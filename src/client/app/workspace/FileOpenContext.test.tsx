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
  expect(filePreviewPresentation(entry)).toMatchObject({ inlineSource: false, office: true });
  expect(
    filePreviewPresentation({ ...entry, name: '方案.docx', preview: undefined })
  ).toMatchObject({ office: true });
  expect(
    filePreviewPresentation({
      ...entry,
      kind: 'attachment',
      name: '方案.pdf',
      mediaType: 'application/pdf'
    })
  ).toMatchObject({ office: true, kind: 'pdf' });
  expect(
    filePreviewPresentation({
      ...entry,
      kind: 'attachment',
      name: 'page.html',
      mediaType: 'text/html'
    })
  ).toMatchObject({ office: true, kind: 'html' });
});
