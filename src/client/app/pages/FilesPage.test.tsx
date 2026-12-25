import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import FilesPage from './FilesPage';
import * as device from '@keeco/shared/api/mobileDevice';
import { ApiError } from '@keeco/shared/api/errors';
import { MobileShellProvider, MobileShellTopBar } from '@keeco/components/mobile/MobileShell';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { MaterialHistory, MaterialsMobileHead } from '../workspace/MaterialsNavigation';
import { UIAvailabilityContext, UISurfaceProvider } from '@keeco/shared/pluginUI';
import { registerFilePanel } from '@keeco/shared/test/filePanel';

vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  OfficePreviewSurface: ({
    documentId,
    attachmentId,
    name,
    onClose
  }: {
    documentId?: string;
    attachmentId?: string;
    name: string;
    onClose: () => void;
  }) => (
    <div aria-label="文档渲染器" data-document-id={documentId} data-attachment-id={attachmentId}>
      {name}
      <button onClick={onClose}>关闭文档</button>
    </div>
  )
}));

const request = vi.hoisted(() => vi.fn());
const command = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', async (load) => ({
  ...(await load<typeof import('@keeco/shared/api')>()),
  apiQuery: request,
  apiRequest: command
}));

vi.mock('@keeco/shared/auth/useSignedIn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/useSignedIn')>();
  return { ...actual, useSignedIn: () => true };
});

vi.mock('@keeco/components/advanced/auth/GuestAccess', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/GuestAccess')>();
  return { ...actual, GuestAccessEmpty: () => null };
});

vi.mock('@keeco/shared/auth', () => ({
  // The identity scopes the files tab storage; without a user the workbench
  // runs unpersisted and the retained-tab round trips cannot happen.
  useAuth: () => ({ status: 'authenticated', user: { id: 'u', tenantId: 't' } })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('@keeco/shared/hooks', () => ({
  useKnowledgeBases: () => ({
    data: [{ id: 'team-base', name: '团队资料库', itemCount: 2 }],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  })
}));
vi.mock('@keeco/plugins/knowledge/client/hooks', () => ({
  useKnowledgeBases: () => ({
    data: [{ id: 'team-base', name: '团队资料库', itemCount: 2 }],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  })
}));

vi.mock('../session/sessionApi', async (load) => ({
  ...(await load<typeof import('../session/sessionApi')>()),
  listSessions: async () => ({ sessions: [{ id: 'session', title: '产品研发' }] }),
  describeSessionResource: async () => ({
    name: '交付报告',
    mediaType: 'text/plain',
    contentLength: 12
  })
}));
vi.mock('@keeco/shared/api/client', async (load) => ({
  ...(await load<typeof import('@keeco/shared/api/client')>()),
  apiGet: async (path: string) =>
    path.endsWith('/highlights')
      ? { highlights: [], nextCursor: null }
      : {
          links: [
            {
              linkId: 'delivery',
              relation: 'artifact_delivery',
              sessionId: 'session',
              resourceId: 'document:doc',
              versionRef: 'v1',
              linkedAt: '2026-09-27T00:00:00Z'
            }
          ]
        }
}));

const entry = (id: string, kind: string, name: string) => ({
  id,
  kind,
  name,
  mediaType:
    kind === 'document'
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'text/plain',
  sizeBytes: 10,
  version: 1,
  updatedAt: '2026-09-27T00:00:00Z'
});
async function openRow(target: HTMLElement | Promise<HTMLElement>) {
  const element = await target;
  await act(async () => {
    fireEvent.click(element);
  });
}
function BrowserHarness() {
  const location = useLocation();
  return (
    <>
      <QueryClientProvider client={new QueryClient()}>
        <FilesPage />
      </QueryClientProvider>
      <output aria-label="页面地址">{location.pathname + location.search}</output>
    </>
  );
}

beforeEach(() => {
  request.mockImplementation(async (path, options) =>
    path.endsWith('/entry')
      ? { ...entry('doc', 'document', '调研报告'), preview: '报告正文' }
      : {
          ancestors: options.query.parentId ? [{ id: 'folder', name: '项目资料' }] : [],
          hasMore: false,
          directoriesReady: true,
          data: options.query.parentId
            ? [entry('doc', 'document', '调研报告')]
            : [entry('folder', 'folder', '项目资料')]
        }
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.removeItem('keeco.materials.recent:undefined:undefined');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('keeps a file deep link bound to its plugin and shows management after deactivation', async () => {
  const { root, registry, dispose } = registerFilePanel('templates', () => <div>模板面板</div>);
  const other = vi.fn(async () => () => <div>其他面板</div>);
  registry.registerSlot(
    root,
    { installationId: 'other', moduleId: 'other', version: '1.0.0', generation: 'first' },
    { name: 'files.section', key: 'templates' },
    other
  );
  render(
    <MemoryRouter initialEntries={['/files?section=templates']}>
      <UIAvailabilityContext.Provider value={{ ready: true, managementHref: '/market/plugins' }}>
        <UISurfaceProvider value={registry}>
          <BrowserHarness />
        </UISurfaceProvider>
      </UIAvailabilityContext.Provider>
    </MemoryRouter>
  );
  expect(await screen.findByText('模板面板')).toBeTruthy();
  act(() => {
    dispose();
  });
  expect(screen.queryByText('模板面板')).toBeNull();
  expect(screen.getByText('插件已停用或暂不可用')).toBeTruthy();
  expect(screen.getByRole('link', { name: '插件管理' }).getAttribute('href')).toBe(
    '/market/plugins'
  );
  expect(other).not.toHaveBeenCalled();
});

describe('mobile files', () => {
  function phone(path: string | { pathname: string; search: string; state: unknown } = '/files') {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media === MOBILE_FORM_QUERY || media === '(pointer: coarse)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }));
    render(
      <MemoryRouter initialEntries={[path]}>
        <MobileShellProvider>
          <MobileShellTopBar title="文件" />
          <MaterialHistory>
            <MaterialsMobileHead area="files" current="self" />
            <BrowserHarness />
          </MaterialHistory>
        </MobileShellProvider>
      </MemoryRouter>
    );
  }

  it('opens only the original selected in the mobile session and passes its location to the system', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    const location = { ref: 'f52fd6c1-8fa9-426f-a776-c50f5f7fb928', path: '目录/笔记.txt' };
    const read = vi.spyOn(device, 'readDeviceFile').mockResolvedValue({
      name: '笔记.txt',
      digest: '1'.repeat(64),
      writable: false,
      canOpen: true,
      blob: new Blob(['本机原件'], { type: 'text/plain' })
    });
    const open = vi.spyOn(device, 'updateDeviceFile').mockResolvedValue(undefined);
    try {
      phone({ pathname: '/files', search: '?section=local', state: { deviceFile: location } });
      expect(screen.getByRole('link', { name: '本机文件' }).getAttribute('href')).toBe(
        '/files?section=local'
      );
      await openRow(screen.findByRole('button', { name: '在系统中打开' }));
      expect(read).toHaveBeenCalledWith(location, expect.any(AbortSignal));
      expect(open).toHaveBeenCalledWith(location, { mode: 'open' }, expect.any(AbortSignal));
      read.mockResolvedValueOnce({
        name: '笔记.txt',
        digest: '2'.repeat(64),
        writable: false,
        canOpen: true,
        blob: new Blob(['修改后的原件'], { type: 'text/plain' })
      });
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(read).toHaveBeenLastCalledWith(location, expect.any(AbortSignal));
      expect(open).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      open.mockRestore();
    }
  });

  it('hands a large Android original to the system without first loading its bytes', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    const location = { ref: 'f52fd6c1-8fa9-426f-a776-c50f5f7fb928', path: '影片.mp4' };
    const describe = vi
      .spyOn(device, 'describeMobileDevice')
      .mockResolvedValue({ actions: ['folder.fetch'], shared: false, canOpenFiles: true });
    const list = vi
      .spyOn(device, 'performMobileDeviceAction')
      .mockResolvedValueOnce({
        status: 'completed',
        records: [{ ref: location.ref, name: '影像' }]
      })
      .mockResolvedValueOnce({
        status: 'completed',
        records: [{ kind: 'file', name: location.path, path: location.path, sizeBytes: 50000000 }]
      });
    const read = vi.spyOn(device, 'readDeviceFile');
    const open = vi.spyOn(device, 'updateDeviceFile').mockResolvedValue(undefined);
    try {
      phone('/files?section=local');
      await openRow(screen.findByText('影像'));
      await openRow(screen.findByText(location.path));
      expect(open).toHaveBeenCalledWith(location, { mode: 'open' }, expect.any(AbortSignal));
      expect(read).not.toHaveBeenCalled();
    } finally {
      for (const spy of [describe, list, read, open]) spy.mockRestore();
    }
  });

  it('keeps the native file location and search while switching between real catalog types', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    phone('/files?section=self&folderId=folder&q=report');
    expect(screen.queryByRole('link', { name: '模板' })).toBeNull();
    for (const [label, type] of [
      ['文档', 'document'],
      ['附件', 'attachment']
    ] as const) {
      const link = screen.getByRole('link', { name: label });
      await openRow(link);
      expect(link.getAttribute('aria-current')).toBe('page');
      expect(request).toHaveBeenCalledWith(
        '/api/v1/files',
        expect.objectContaining({ query: { parentId: 'folder', type, query: 'report', offset: 0 } })
      );
    }
    await openRow(screen.getByRole('link', { name: '最近产物' }));
    expect(screen.getByLabelText('页面地址').textContent).toBe(
      '/files?section=self&folderId=folder&q=report'
    );
  });

  it('offers the current file catalog instead of loading a native template plugin', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    phone('/files?section=templates');
    // The templates surface now loads the market plugin (unavailable state in
    // this offline harness) instead of a retired native template fallback.
    expect(screen.getByRole('heading', { name: '模板' })).toBeTruthy();
    expect(screen.getByText('插件已停用或暂不可用')).toBeTruthy();
    await openRow(screen.getByRole('link', { name: '最近产物' }));
    expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self');
  });

  it('retains the folder and query when applying filters and discards cancelled changes', async () => {
    phone();
    await openRow(screen.findByRole('button', { name: '项目资料' }));
    await screen.findByRole('button', { name: '调研报告' });
    expect(screen.getByRole('link', { name: '最近产物' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('查找当前列表'), { target: { value: '调研' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选文件' }));
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: '文件类型' }));
    fireEvent.click(
      await screen.findByText('文档', { selector: '.ant-select-item-option-content' })
    );
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByLabelText('页面地址').textContent).not.toContain('type=');
    fireEvent.click(screen.getByRole('button', { name: '筛选文件' }));
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: '文件类型' }));
    fireEvent.click(
      await screen.findByText('附件', { selector: '.ant-select-item-option-content' })
    );
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/api/v1/files',
        expect.objectContaining({
          query: { parentId: 'folder', type: 'attachment', query: '调研', offset: 0 }
        })
      )
    );
    fireEvent.click(screen.getByRole('button', { name: '上级文件夹' }));
    await screen.findByRole('button', { name: '项目资料' });
  });

  it('keeps supported session deliveries in the versioned mobile catalog', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    request.mockResolvedValue({
      syncVersion: 'catalog-version',
      ancestors: [],
      directoriesReady: true,
      data: [entry('item', 'attachment', '说明.txt')],
      hasMore: false
    });
    phone();
    await screen.findByRole('button', { name: '说明.txt' });
    expect(await screen.findByRole('button', { name: '交付报告' })).toBeTruthy();
  });

  it('consumes an unavailable recent link and forgets it without opening it again on refresh', async () => {
    let missing = false;
    const file = entry('old', 'document', '已撤下的报告');
    const read = vi.fn(() => {
      if (missing) throw new ApiError(404, '文件已移除');
      return file;
    });
    request.mockImplementation(async (path) =>
      path.endsWith('/entry')
        ? read()
        : { ancestors: [], directoriesReady: true, data: [file], hasMore: false }
    );
    phone();
    await openRow(screen.findByRole('button', { name: file.name }));
    await screen.findByLabelText('文档渲染器');
    fireEvent.click(screen.getByRole('button', { name: '关闭文档' }));
    const recent = await screen.findByRole('region', { name: '最近打开' });
    missing = true;
    await openRow(within(recent).getByRole('link', { name: /已撤下的报告/ }));
    await screen.findByText('文件已移除');
    expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self');
    expect(screen.queryByRole('region', { name: '最近打开' })).toBeNull();
    read.mockClear();
    await openRow(screen.getByRole('button', { name: '重试' }));
    expect(read).not.toHaveBeenCalled();
  });

  it('preserves a file link across transient errors until an explicit retry succeeds', async () => {
    const file = entry('retry', 'document', '临时报告');
    let offline = true;
    request.mockImplementation(async (path) => {
      if (path.endsWith('/entry')) {
        if (offline) throw new ApiError(503, '临时离线');
        return file;
      }
      return { ancestors: [], directoriesReady: true, data: [], hasMore: false };
    });
    phone('/files?section=self&fileId=retry&fileKind=document&layout=grid');
    await screen.findByText('临时离线');
    expect(screen.getByLabelText('页面地址').textContent).toContain('fileId=retry');
    offline = false;
    await openRow(screen.getByRole('button', { name: '重试' }));
    await screen.findByLabelText('文档渲染器');
    expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self&layout=grid');
  });

  it('opens files from a read-only menu and lists only verified recent visits', async () => {
    request.mockImplementation(async (path) =>
      path.endsWith('/entry')
        ? entry('doc', 'document', '调研报告')
        : {
            ancestors: [],
            directoriesReady: true,
            access: { manage: true },
            data: [entry('doc', 'document', '调研报告')],
            hasMore: false
          }
    );
    phone();
    const updates = await screen.findByRole('region', { name: '最近更新' });
    expect(within(updates).getAllByRole('link')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: '最近打开' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '调研报告 的更多操作' }));
    expect(screen.queryByRole('menuitem', { name: '删除' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '重命名' })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: '打开' }));
    await screen.findByLabelText('文档渲染器');
    fireEvent.click(screen.getByRole('button', { name: '关闭文档' }));
    const history = await screen.findByRole('region', { name: '最近打开' });
    expect(within(history).getByRole('link', { name: /调研报告/ })).toBeTruthy();
    expect(command).not.toHaveBeenCalled();
  });
});

describe('desktop-style file browser', () => {
  it('offers drafting for selected files only while the target panel is available', async () => {
    const { registry, dispose } = registerFilePanel('templates');
    render(
      <MemoryRouter initialEntries={['/files?section=self&folderId=folder']}>
        <UISurfaceProvider value={registry}>
          <BrowserHarness />
        </UISurfaceProvider>
      </MemoryRouter>
    );
    fireEvent.contextMenu(await screen.findByRole('button', { name: '调研报告' }));
    expect(await screen.findByRole('menuitem', { name: '用模板起草' })).toBeTruthy();
    act(() => {
      dispose();
    });
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: '用模板起草' })).toBeNull());
  });

  function observePageEnd() {
    let changeVisibility: ((isIntersecting: boolean) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback, { root }: IntersectionObserverInit) {
          expect(root).toBe(screen.getByLabelText('产物文件区域'));
          changeVisibility = (isIntersecting) =>
            callback(
              [{ isIntersecting } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver
            );
        }

        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
    );
    return (visible: boolean) => changeVisibility?.(visible);
  }

  it('opens personal, shared and result lists without a session sidebar', async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
    expect(await screen.findByRole('button', { name: '交付报告' })).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: '文件资源管理器' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: '项目与会话' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: '工作空间位置' })).toBeNull();
    unmount();
    render(
      <MemoryRouter initialEntries={['/files?section=tenant']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    expect(await screen.findByRole('button', { name: '团队资料库' })).toBeTruthy();

    cleanup();
    render(
      <MemoryRouter initialEntries={['/files?section=results']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    expect(await screen.findByRole('button', { name: '交付报告' })).toBeTruthy();
  });
  it.each([401, 403, 404, 503])(
    'keeps earlier pages only for a transient error on page two (%s)',
    async (status) => {
      const changeVisibility = observePageEnd();
      const offsets: number[] = [];
      request.mockImplementation(async (path, { query }) => {
        if (path !== '/api/v1/files') return { scopes: [] };
        offsets.push(query.offset);
        if (query.offset && offsets.length === 2) throw new ApiError(status, '目录不可用');
        return {
          ancestors: [],
          hasMore: !query.offset,
          directoriesReady: true,
          data: [
            query.offset
              ? entry('more', 'attachment', '下页.txt')
              : entry('old', 'attachment', '私有附件.txt')
          ]
        };
      });
      render(
        <MemoryRouter initialEntries={['/files?section=self']}>
          <BrowserHarness />
        </MemoryRouter>
      );
      await screen.findByRole('button', { name: '私有附件.txt' });
      act(() => changeVisibility(true));
      await screen.findByText('目录不可用');
      expect(Boolean(screen.queryByRole('button', { name: '私有附件.txt' }))).toBe(status === 503);
      if (status === 503) {
        const retry = screen.getByRole('button', { name: '重试' });
        expect(retry.closest('.file-system-content')).toBeTruthy();
        fireEvent.click(retry);
        await screen.findByRole('button', { name: '下页.txt' });
        expect(offsets).toEqual([0, 1, 1]);
        expect(screen.getByRole('button', { name: '私有附件.txt' })).toBeTruthy();
      }
    }
  );
  it('retains directory rows on a failed refresh, then removes them on access loss', async () => {
    const first = {
      ancestors: [],
      directoriesReady: true,
      data: [entry('item', 'attachment', '发布清单.xlsx')],
      hasMore: false
    };
    let status = 0;
    request.mockImplementation(async (path) => {
      if (path !== '/api/v1/files') return { scopes: [] };
      if (status) throw new ApiError(status, status === 503 ? '暂时无法连接' : '目录权限已撤销');
      return first;
    });
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    const row = await screen.findByRole('button', { name: '发布清单.xlsx' });
    status = 503;
    fireEvent.click(screen.getByRole('button', { name: '刷新文件列表' }));
    const notice = await screen.findByText('暂时无法连接');
    expect(notice.closest('.status-notice--overlay')).toBeTruthy();
    expect(screen.getByRole('button', { name: '发布清单.xlsx' })).toBe(row);
    status = 403;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('目录权限已撤销');
    expect(screen.queryByText('发布清单.xlsx')).toBeNull();
  });
  it('restarts pagination when the directory changes between pages', async () => {
    const changeVisibility = observePageEnd();
    const offsets: number[] = [];
    request.mockImplementation(async (path, { query }) => {
      if (path !== '/api/v1/files') return { version: 'a' };
      offsets.push(query.offset);
      const first = offsets.length === 1;
      return {
        ancestors: [],
        hasMore: first,
        directoriesReady: true,
        syncVersion: first ? 'a' : 'b',
        data: [
          entry('file', 'attachment', first ? '原版.txt' : query.offset ? '过期页.txt' : '新版.txt')
        ]
      };
    });
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await screen.findByRole('button', { name: '原版.txt' });
    act(() => changeVisibility(true));
    await screen.findByRole('button', { name: '新版.txt' });
    expect(offsets).toEqual([0, 1, 0]);
    expect(screen.queryByRole('button', { name: /原版|过期页/ })).toBeNull();
  });
  it('appends the next page when the end of the file list comes into view', async () => {
    const listPage = vi.fn((offset: number) => ({
      ancestors: [],
      hasMore: offset === 0,
      directoriesReady: true,
      data: [entry(`page-${offset}`, 'attachment', offset === 0 ? '第一页.txt' : '第二页.txt')]
    }));
    request.mockImplementation(async (path, { query }) =>
      path === '/api/v1/files' ? listPage(query.offset) : { scopes: [] }
    );
    const changeVisibility = observePageEnd();
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await screen.findByRole('button', { name: '第一页.txt' });
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
    act(() => changeVisibility?.(false));
    expect(listPage.mock.calls).toEqual([[0]]);

    act(() => changeVisibility?.(true));
    await screen.findByRole('button', { name: '第二页.txt' });
    expect(screen.getByRole('button', { name: '第一页.txt' })).toBeTruthy();
    expect(listPage.mock.calls).toEqual([[0], [1]]);
  });
  it.each(['/files', '/files?section=self', '/files?section=results', '/files?view=recent'])(
    'opens the current file once across catalog and session versions and keeps independent namesakes at %s',
    async (route) => {
      const file = { ...entry('doc', 'document', '交付报告'), version: 2 };
      const other = { ...file, id: 'another-document' };
      request.mockImplementation(async (path, options) => {
        if (path.endsWith('/scopes')) return { scopes: [] };
        if (path.endsWith('/entry')) return options.query.id === file.id ? file : other;
        return { data: [file, other], ancestors: [], hasMore: false, directoriesReady: true };
      });
      render(
        <MemoryRouter initialEntries={[route]}>
          <BrowserHarness />
        </MemoryRouter>
      );
      const merged = await screen.findByText('产物、产品研发');
      const row = merged.closest<HTMLElement>('[role="listitem"]')!;
      expect(screen.getAllByRole('button', { name: '交付报告' })).toHaveLength(2);
      await openRow(within(row).getByRole('button', { name: '交付报告' }));
      expect((await screen.findByLabelText('文档渲染器')).getAttribute('data-document-id')).toBe(
        'doc'
      );
    }
  );
  it('opens in list view and preserves an explicitly chosen layout while navigating', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
    expect(container.querySelector('.file-system-entries[data-layout="list"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看方式' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '卡片' }));
    expect(container.querySelector('.file-system-entries[data-layout="grid"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看方式' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '列表' }));
    expect(container.querySelector('.file-system-entries[data-layout="list"]')).toBeTruthy();
    await openRow(screen.getByRole('button', { name: /^项目资料$/ }));
    await screen.findByRole('button', { name: /^调研报告$/ });
    expect(container.querySelector('.file-system-entries[data-layout="list"]')).toBeTruthy();
    await openRow(screen.getByRole('button', { name: /^调研报告$/ }));
    await screen.findByLabelText('文档渲染器');
    expect(screen.getByRole('tab', { name: '调研报告' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    // The browser is no longer a sibling tab: closing the artifact tab is the
    // way back, and the explicitly chosen layout survives the round trip.
    fireEvent.click(screen.getByRole('button', { name: '关闭标签页：调研报告' }));
    await waitFor(() => expect(screen.queryByRole('tab', { name: '调研报告' })).toBeNull());
    expect(container.querySelector('.file-system-entries[data-layout="list"]')).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
        name: '产物'
      })
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
    await waitFor(() =>
      expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self&layout=list')
    );
  });
  it('navigates from a typed folder address and keeps the current directory on failure', async () => {
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
    const area = screen.getByLabelText('产物文件区域');
    const goTo = (value: string) => {
      fireEvent.keyDown(area, { key: 'l', ctrlKey: true });
      fireEvent.change(screen.getByRole('textbox', { name: '文件夹路径' }), {
        target: { value }
      });
      fireEvent.submit(screen.getByRole('textbox', { name: '文件夹路径' }).closest('form')!);
    };
    goTo('cd /项目资料');
    await screen.findByRole('button', { name: /^调研报告$/ }, { timeout: 5000 });
    expect(screen.getByLabelText('页面地址').textContent).toBe(
      '/files?section=self&folderId=folder'
    );
    goTo('不存在');
    const errorDialog = await screen.findByRole(
      'dialog',
      { name: '目录读取失败' },
      { timeout: 5000 }
    );
    expect(within(errorDialog).getByText('目录不存在或不可访问')).toBeTruthy();
    expect(area.contains(errorDialog)).toBe(false);
    expect(screen.getByLabelText('页面地址').textContent).toBe(
      '/files?section=self&folderId=folder'
    );
    fireEvent.click(within(errorDialog).getByRole('button', { name: /确\s*定/ }));
    const address = screen.getByRole<HTMLInputElement>('textbox', { name: '文件夹路径' });
    await waitFor(() => expect(document.activeElement).toBe(address));
    expect(address.value).toBe('不存在');
    fireEvent.change(address, { target: { value: 'cd ..' } });
    await act(async () => {
      fireEvent.submit(address.closest('form')!);
    });
    await waitFor(() =>
      expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self')
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
  });
  it('moves rows into folders and back to the parent through catalog commands', async () => {
    const file = {
      ...entry('notes', 'document', '会议纪要.docx'),
      parentId: null as string | null
    };
    const folder = { ...entry('archive', 'folder', '归档'), parentId: null };
    request.mockImplementation(async (route, options) => {
      if (route.endsWith('/version')) return { version: 'a'.repeat(64) };
      const parentId = options.query.parentId ?? null;
      return {
        ancestors: parentId ? [{ id: folder.id, name: folder.name }] : [],
        hasMore: false,
        directoriesReady: true,
        access: { manage: true },
        data: [folder, file].filter((item) => item.parentId === parentId)
      };
    });
    command.mockImplementation(async (_route, { body }) => {
      file.parentId = body.operation.parentId;
      return { id: file.id };
    });
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    const area = within(await screen.findByLabelText('产物文件区域'));
    const row = (name: string) => area.findByRole('button', { name });
    const data = new Map<string, string>();
    const dataTransfer = {
      get types() {
        return [...data.keys()];
      },
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? ''
    };
    const start = async (name: string) => {
      const source = await row(name);
      expect(source.getAttribute('draggable')).toBe('true');
      fireEvent.dragStart(source, { dataTransfer });
    };
    await start(folder.name);
    const target = await row(folder.name);
    expect(fireEvent.dragOver(target, { dataTransfer })).toBe(true);
    fireEvent.drop(target, { dataTransfer });
    fireEvent.dragEnd(target, { dataTransfer });
    expect(command).not.toHaveBeenCalled();

    await start(file.name);
    expect(fireEvent.dragOver(target, { dataTransfer })).toBe(false);
    expect(target.closest('[data-file-drop="true"]')).toBeTruthy();
    fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(area.queryByRole('button', { name: file.name })).toBeNull());
    expect(command).toHaveBeenLastCalledWith(
      '/api/v1/files/commands',
      expect.objectContaining({
        body: expect.objectContaining({
          operation: {
            action: 'move',
            source: { kind: 'document', id: file.id },
            parentId: folder.id
          }
        })
      })
    );

    await openRow(target);
    await start(file.name);
    const parent = screen.getByRole('button', { name: '上级文件夹' });
    expect(fireEvent.dragOver(parent, { dataTransfer })).toBe(false);
    fireEvent.drop(parent, { dataTransfer });
    await waitFor(() => expect(area.queryByRole('button', { name: file.name })).toBeNull());
    expect(command).toHaveBeenCalledTimes(2);
    expect(file.parentId).toBeNull();
  });
  it('opens a document without a session list and returns to the same folder', async () => {
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await openRow(screen.findByRole('button', { name: /^项目资料$/ }));
    await openRow(screen.findByRole('button', { name: /^调研报告$/ }));
    expect((await screen.findByLabelText('文档渲染器')).getAttribute('data-document-id')).toBe(
      'doc'
    );
    expect(screen.queryByRole('navigation', { name: '项目与会话' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: '文件详情' })).toBeNull();
    expect(screen.queryByRole('button', { name: '详情' })).toBeNull();
    const destination = '/files?section=self&folderId=folder';
    expect(screen.getByLabelText('页面地址').textContent).toBe(destination);
    expect(request.mock.calls.some(([, options]) => options.query?.parentId === 'folder')).toBe(
      true
    );
  });
  it('shows the selected file root while keeping the open artifact tab', async () => {
    render(
      <MemoryRouter initialEntries={['/files?section=self&folderId=folder']}>
        <BrowserHarness />
        <Link to="/files?section=local">此电脑</Link>
        <Link to="/files?section=self">最近产物</Link>
      </MemoryRouter>
    );
    await openRow(screen.findByRole('button', { name: '调研报告' }));
    await screen.findByLabelText('文档渲染器');
    fireEvent.click(screen.getByRole('link', { name: '此电脑' }));
    // The local root is a catalog location, not a tab; the open artifact
    // survives the section round trip through the files tab storage.
    expect(
      await screen.findByRole('heading', { name: '本机文件' }, { timeout: 5000 })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '最近产物' }));
    // The files workbench retains tabs without reactivating them on return.
    expect(
      await screen.findByRole('tab', { name: '调研报告', selected: false }, { timeout: 5000 })
    ).toBeTruthy();
  });
  it('restores the folder scroll position after closing a preview', async () => {
    render(
      <MemoryRouter initialEntries={['/files?section=self&layout=list']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await openRow(screen.findByRole('button', { name: /^项目资料$/ }));
    await screen.findByRole('button', { name: /^调研报告$/ });
    const area = screen.getByLabelText('产物文件区域');
    area.scrollTop = 180;
    fireEvent.scroll(area);
    await openRow(screen.getByRole('button', { name: /^调研报告$/ }));
    await screen.findByLabelText('文档渲染器');
    fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
    await screen.findByRole('button', { name: /^调研报告$/ });
    expect(screen.getByLabelText('产物文件区域').scrollTop).toBe(180);
  });
  it.each([403, 404])(
    'unmounts the previously verified document on loss of access (%s)',
    async (status) => {
      let denied = false;
      const file = entry('doc', 'document', '评审记录');
      request.mockImplementation(async (path) => {
        if (path.endsWith('/entry')) {
          if (denied) throw new ApiError(status, '文件已移除');
          return file;
        }
        return { data: [file], ancestors: [], hasMore: false, directoriesReady: true };
      });
      render(
        <MemoryRouter initialEntries={['/files?section=self&q=评审']}>
          <BrowserHarness />
        </MemoryRouter>
      );
      const row = await screen.findByRole('button', { name: '评审记录' });
      await openRow(row);
      await screen.findByLabelText('文档渲染器');
      fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
      denied = true;
      await openRow(row);
      await screen.findByText(status === 403 ? '没有此文件的读取权限' : '文件已移除');
      expect(screen.queryByRole('button', { name: '重试文件预览' })).toBeNull();
      expect(screen.queryByLabelText('文档渲染器')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /^返回列表$/ }));
      // Issue #93: the search input lives in the materials navigation, so the
      // surviving filter state is the q term in the page address.
      expect(screen.getByLabelText('页面地址').textContent).toContain('q=评审');
    }
  );
  it('opens attachments with their attachment identity and returns to the same folder', async () => {
    request.mockImplementation(async (path) =>
      path.endsWith('/entry')
        ? entry('attachment', 'attachment', '资料.docx')
        : { data: [], ancestors: [], hasMore: false, directoriesReady: true }
    );
    render(
      <MemoryRouter
        initialEntries={[
          '/files?folderId=folder&fileKind=attachment&fileId=attachment&layout=list'
        ]}
      >
        <BrowserHarness />
      </MemoryRouter>
    );
    expect((await screen.findByLabelText('文档渲染器')).getAttribute('data-attachment-id')).toBe(
      'attachment'
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭文档' }));
    await waitFor(() =>
      expect(screen.getByLabelText('页面地址').textContent).toBe(
        '/files?folderId=folder&layout=list'
      )
    );
    await waitFor(() => expect(screen.queryByLabelText('文档渲染器')).toBeNull());
  });
  it('returns to the root from breadcrumbs without duplicate navigation controls', async () => {
    render(
      <MemoryRouter initialEntries={['/files?section=self']}>
        <BrowserHarness />
      </MemoryRouter>
    );
    await openRow(screen.findByRole('button', { name: /^项目资料$/ }));
    await screen.findByRole('button', { name: /^调研报告$/ });
    expect(screen.queryByRole('button', { name: '上一级文件夹' })).toBeNull();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
        name: '产物'
      })
    );
    await screen.findByRole('button', { name: /^项目资料$/ });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^调研报告$/ })).toBeNull());
    await waitFor(() =>
      expect(screen.getByLabelText('页面地址').textContent).toBe('/files?section=self')
    );
  });
});

it('keeps the original files workspace while requesting the document filter', async () => {
  render(
    <MemoryRouter initialEntries={['/files?type=document&layout=list']}>
      <BrowserHarness />
    </MemoryRouter>
  );
  await screen.findByRole('list', { name: '文件列表' });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/v1/files',
      expect.objectContaining({ query: expect.objectContaining({ type: 'document' }) })
    )
  );
  // Issue #93: create moved to the materials navigation; the explorer's own
  // type filter still marks the original files workspace.
  expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
});

it('recovers the file list after retry', async () => {
  let enabled = false;
  request.mockImplementation(async () => {
    if (!enabled) throw new ApiError(503, '文件目录正在恢复', { code: 'file_operation_failed' });
    return {
      data: [entry('drafts', 'folder', '草稿')],
      ancestors: [],
      hasMore: false,
      directoriesReady: true
    };
  });
  render(
    <MemoryRouter initialEntries={['/files?section=self']}>
      <BrowserHarness />
    </MemoryRouter>
  );
  expect(await screen.findByText('文件目录正在恢复')).toBeTruthy();
  enabled = true;
  fireEvent.click(screen.getByRole('button', { name: '刷新文件列表' }));
  const list = await screen.findByRole('list', { name: '文件列表' });
  expect(await within(list).findByRole('button', { name: '草稿' })).toBeTruthy();
});
