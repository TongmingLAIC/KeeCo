import { App as AntdApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import { ApiError } from '@keeco/shared/api/errors';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import KnowledgeHubPage from './KnowledgeHubPage';
import { MaterialsMobileHead, MaterialsNavigation } from '../../workspace/MaterialsNavigation';

const sharedMock = vi.hoisted(() => ({
  fileSearch: vi.fn(),
  fileEntry: vi.fn(),
  listProjects: vi.fn(async () => ({
    available: true,
    projects: [{ id: 'demo', name: '工程项目', lifecycle: 'active' }]
  })),
  useKnowledgeBase: vi.fn(),
  useKnowledgeBases: vi.fn(),
  useCreateKnowledgeBase: vi.fn(),
  useKnowledgeDocuments: vi.fn(),
  useKnowledgeWorkflowUsage: vi.fn()
}));

const state = vi.hoisted(() => ({
  mobile: false,
  signedIn: true,
  permissions: new Set<string>(),
  knowledgeAvailable: true,
  readOnly: false
}));

vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiCommand: sharedMock.fileSearch,
  apiQuery: sharedMock.fileEntry
}));
vi.mock('../../workspace/FilePreviewDialog', () => ({
  FilePreviewDialog: ({
    entry,
    onClose,
    purpose
  }: {
    entry: { name: string };
    onClose: () => void;
    purpose: string;
  }) => (
    <button onClick={onClose}>
      {purpose} {entry.name}
    </button>
  )
}));
vi.mock('../../session/useRemoteSessionGroups', () => ({
  useRemoteSessionGroups: () => ({ enabled: false })
}));

vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: sharedMock.listProjects,
  projectManagementHref: (id: string) => '/projects?project=' + id
}));

vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return {
    ...actual,
    useAuth: () => ({
      status: state.signedIn ? 'authenticated' : 'unauthenticated',
      user: { name: 'Tester', tenantId: 'tenant-1', accountId: 'owner' }
    }),
    useCan: (perm: string) => state.permissions.has(perm)
  };
});

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useKnowledgeBase: sharedMock.useKnowledgeBase,
    useKnowledgeBases: sharedMock.useKnowledgeBases,
    useCreateKnowledgeBase: sharedMock.useCreateKnowledgeBase,
    useKnowledgeDocuments: sharedMock.useKnowledgeDocuments,
    useKnowledgeWorkflowUsage: sharedMock.useKnowledgeWorkflowUsage
  };
});
vi.mock('@keeco/plugins/knowledge/client/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/plugins/knowledge/client/hooks')>();
  return {
    ...actual,
    useKnowledgeBase: sharedMock.useKnowledgeBase,
    useKnowledgeBases: sharedMock.useKnowledgeBases,
    useCreateKnowledgeBase: sharedMock.useCreateKnowledgeBase,
    useKnowledgeDocuments: sharedMock.useKnowledgeDocuments,
    useKnowledgeWorkflowUsage: sharedMock.useKnowledgeWorkflowUsage
  };
});

vi.mock('../../../shared/host/useHostFeature', () => ({
  useHostFeature: () => state.knowledgeAvailable
}));

vi.mock('../../../shared/hooks/useFileReadOnlyPresentation', () => ({
  useFileReadOnlyPresentation: () => state.readOnly
}));

vi.mock('@keeco/components/advanced/auth/GuestAccess', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/GuestAccess')>();
  return {
    ...actual,
    GuestAccessEmpty: ({ description }: { description: string }) => <div>{description}</div>
  };
});

vi.mock('@keeco/shared/auth/useSignedIn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/useSignedIn')>();
  return { ...actual, useSignedIn: () => state.signedIn };
});

function baseFixture(overrides: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    id: 'kb-1',
    tenantId: 'tenant-1',
    ownerUserId: undefined,
    name: '产品手册',
    description: '对外产品的使用手册',
    kind: 'vector',
    config: {},
    visibility: 'tenant',
    engineType: 'ragflow',
    engineDatasetId: 'ds-1',
    engineConfig: {},
    status: 'ready',
    itemCount: 12,
    enabled: true,
    createdAt: '2026-08-01T08:00:00Z',
    updatedAt: '2026-11-10T09:20:00Z',
    ...overrides
  };
}

function documentFixture() {
  return {
    id: 'doc-1',
    tenantId: 'tenant-1',
    knowledgeBaseId: 'kb-1',
    name: 'manual.md',
    mimeType: 'text/markdown',
    sizeBytes: 2048,
    checksum: 'sha256:abc',
    uploaderUserId: 'user-1',
    status: 'indexed',
    parseProgress: 100,
    engineDocumentId: 'engine-doc-1',
    createdAt: '2026-08-20T08:00:00Z',
    updatedAt: '2026-08-20T08:01:00Z'
  };
}

function renderKnowledgeHub(path = '/knowledge') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AntdApp>
        <MemoryRouter initialEntries={[path]}>
          <KnowledgeHubPage />
        </MemoryRouter>
      </AntdApp>
    </QueryClientProvider>
  );
}

describe('KnowledgeHubPage', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: state.mobile && query === MOBILE_FORM_QUERY,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    state.mobile = false;
    state.signedIn = true;
    state.permissions = new Set(['workspace.content.manage']);
    state.knowledgeAvailable = true;
    state.readOnly = false;
    sharedMock.useKnowledgeBase.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    });
    sharedMock.useKnowledgeBases.mockImplementation(
      (scope: 'self' | 'tenant', options?: { enabled?: boolean }) => ({
        data:
          options?.enabled === false
            ? undefined
            : scope === 'tenant'
              ? [baseFixture()]
              : [
                  baseFixture({
                    id: 'kb-2',
                    name: '我的笔记',
                    visibility: 'private',
                    itemCount: 6
                  })
                ],
        isLoading: false,
        error: null,
        refetch: vi.fn()
      })
    );
    sharedMock.useCreateKnowledgeBase.mockReturnValue({ mutateAsync: vi.fn() });
    sharedMock.useKnowledgeDocuments.mockReturnValue({
      data: [documentFixture()],
      isLoading: false,
      error: null,
      refetch: vi.fn()
    });
    sharedMock.useKnowledgeWorkflowUsage.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
      refetch: vi.fn()
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the selected mobile scope and returns to the filtered list', async () => {
    state.mobile = true;
    state.readOnly = true;
    sharedMock.useKnowledgeBases.mockImplementation((scope: string) => ({
      data: [baseFixture(scope === 'self' ? { name: '我的笔记', visibility: 'private' } : {})]
    }));
    renderKnowledgeHub();
    expect(screen.getByText('产品手册')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '搜索资料来源' }));
    fireEvent.change(screen.getByPlaceholderText('搜索资料来源'), { target: { value: '笔记' } });
    fireEvent.click(screen.getByRole('button', { name: /我的笔记/ }));
    expect(await screen.findByText('manual.md')).toBeTruthy();
    expect(sharedMock.useKnowledgeDocuments).toHaveBeenCalledWith('self', 'kb-1');
    expect(screen.getByRole('button', { name: '上传文件' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回知识库' }));
    expect(screen.getByDisplayValue('笔记')).toBeTruthy();
    expect(screen.queryByText('产品手册')).toBeNull();
  });

  it('offers local sources but never requests unsupported knowledge data on native', async () => {
    state.mobile = true;
    state.knowledgeAvailable = false;
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    sharedMock.useKnowledgeBases.mockClear();
    renderKnowledgeHub();
    const project = await screen.findByRole('link', { name: /工程项目/ });
    expect(project.getAttribute('href')).toBe('/projects?project=demo');
    expect(screen.getByRole('link', { name: /本机文件/ }).getAttribute('href')).toBe('/files');
    expect(screen.queryByRole('button', { name: '新建知识库' })).toBeNull();
    expect(sharedMock.useKnowledgeBases.mock.calls.every(([, options]) => !options.enabled)).toBe(
      true
    );
  });

  it('scopes native file lookup, pages and returns from an authorized preview', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    sharedMock.listProjects.mockClear();
    const match = {
      id: 'report',
      kind: 'document',
      category: 'files',
      title: '材料.md',
      excerpt: '项目交付'
    };
    sharedMock.fileSearch
      .mockResolvedValueOnce({ items: [match], unavailable: [], hasMore: true })
      .mockResolvedValueOnce({
        items: [match, { ...match, id: 'next', title: '附件.pdf', kind: 'attachment' }],
        unavailable: [],
        hasMore: false
      });
    sharedMock.fileEntry.mockResolvedValueOnce({ kind: 'document', id: 'report', name: '材料.md' });
    renderKnowledgeHub('/knowledge?sources=files&q=交付');
    expect(await screen.findByText('项目交付')).toBeTruthy();
    expect(sharedMock.listProjects).not.toHaveBeenCalled();
    expect(screen.queryByText('知识库')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('附件.pdf')).toBeTruthy();
    expect(sharedMock.fileSearch).toHaveBeenLastCalledWith(
      '/api/v1/search/query',
      expect.objectContaining({ category: 'files', query: '交付', offset: 1 }),
      expect.anything()
    );
    fireEvent.click(screen.getByRole('button', { name: /材料.md/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'input 材料.md' }));
    expect(sharedMock.fileEntry).toHaveBeenCalledWith(
      '/api/v1/files/entry',
      expect.objectContaining({ query: { kind: 'document', id: 'report' } })
    );
    expect(screen.getByDisplayValue('交付')).toBeTruthy();
    expect(screen.getByText('附件.pdf')).toBeTruthy();
  });

  it('does not retain file matches once the native source refuses access', async () => {
    state.mobile = true;
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    sharedMock.fileSearch.mockResolvedValueOnce({
      items: [{ kind: 'document', category: 'files', title: '已撤销.md', id: 'stale' }],
      unavailable: ['files'],
      hasMore: false
    });
    renderKnowledgeHub('/knowledge?sources=files');
    expect(await screen.findByText('文件列表暂时无法加载')).toBeTruthy();
    expect(screen.queryByText('已撤销.md')).toBeNull();
  });

  it('does not revive native matches after a refused page and a timed-out retry', async () => {
    state.mobile = true;
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    sharedMock.fileSearch
      .mockResolvedValueOnce({
        items: [{ kind: 'document', category: 'files', title: '旧文件.md', id: 'old' }],
        unavailable: [],
        hasMore: true
      })
      .mockRejectedValueOnce(new ApiError(403, '无权限'))
      .mockRejectedValueOnce(new ApiError(504, '超时'));
    renderKnowledgeHub('/knowledge?sources=files');
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(screen.queryByText('旧文件.md')).toBeNull();
    fireEvent.click(retry);
    await screen.findByRole('button', { name: '重试', busy: false });
    expect(screen.queryByText('旧文件.md')).toBeNull();
  });

  it('keeps native file matches during a page timeout and indicates the file being opened', async () => {
    state.mobile = true;
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    const match = { id: 'local', kind: 'document', category: 'files', title: '范围.md' };
    sharedMock.fileSearch
      .mockResolvedValueOnce({ items: [match], unavailable: [], hasMore: true })
      .mockRejectedValueOnce(new ApiError(504, '请求超时'))
      .mockResolvedValueOnce({ items: [], unavailable: [], hasMore: false });
    let open!: () => void;
    sharedMock.fileEntry.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          open = () => resolve({ kind: match.kind, id: match.id, name: match.title });
        })
    );
    renderKnowledgeHub('/knowledge?sources=files');
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(screen.getByText(match.title)).toBeTruthy();
    fireEvent.click(retry);
    const row = screen.getByRole('button', { name: /范围.md/ });
    fireEvent.click(row);
    expect(row.getAttribute('aria-busy')).toBe('true');
    open();
    expect(await screen.findByRole('button', { name: 'input 范围.md' })).toBeTruthy();
  });

  it.each([MaterialsMobileHead, MaterialsNavigation])(
    'limits native knowledge navigation to connected sources and keeps the query',
    (Navigation) => {
      vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
      render(
        <MemoryRouter initialEntries={['/knowledge?sources=files&q=roadmap']}>
          <Navigation area="knowledge" current="knowledge" />
        </MemoryRouter>
      );
      expect(screen.getByRole('link', { name: '本机文件' }).getAttribute('aria-current')).toBe(
        'page'
      );
      expect(screen.getByRole('link', { name: '项目' }).getAttribute('href')).toBe(
        '/knowledge?sources=projects&q=roadmap'
      );
      expect(screen.queryByRole('link', { name: '记忆' })).toBeNull();
    }
  );

  it('renders the merged accessible listing with columns, subtitles and content counts', () => {
    renderKnowledgeHub();
    expect(screen.queryByRole('heading', { name: '可访问的知识库' })).toBeNull();
    expect(screen.getByText('产品手册')).toBeTruthy();
    expect(screen.getByText('我的笔记')).toBeTruthy();
    expect(screen.getByText('来源')).toBeTruthy();
    expect(screen.getByText('最近更新')).toBeTruthy();
    expect(screen.getByText('内容')).toBeTruthy();
    expect(screen.getAllByText('团队知识库').length).toBeGreaterThan(0);
    expect(screen.getByText('个人知识库')).toBeTruthy();
    expect(screen.getByText('我的知识库')).toBeTruthy();
    expect(screen.getAllByText('12 份').length).toBeGreaterThan(0);
    expect(screen.getAllByText('6 份').length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText('搜索知识库').length).toBeGreaterThan(0);
  });

  it('marks a disabled knowledge base in the listing, matching the detail', () => {
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') => ({
      data: scope === 'tenant' ? [baseFixture({ enabled: false })] : []
    }));
    renderKnowledgeHub();
    // The detail and the compact preview mark a disabled base with 已停用; the
    // merged listing must not present it as an active base by omitting state.
    expect(screen.getByText(/已停用/)).toBeTruthy();
  });

  it('marks a provisioning or failed base in the listing, matching the detail header', () => {
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') => ({
      data: scope === 'tenant' ? [baseFixture({ status: 'failed' })] : []
    }));
    renderKnowledgeHub();
    // A base can be enabled yet still failed to provision; the detail header and
    // the catalog row surface that status, so the merged listing must not read a
    // failed base as healthy by leaving only the document count.
    expect(screen.getByText(/失败/)).toBeTruthy();
  });

  it('keeps new knowledge bases private for users without content management', async () => {
    state.permissions.clear();
    renderKnowledgeHub();
    fireEvent.click(screen.getByRole('button', { name: '新建知识库' }));
    await screen.findByRole('dialog');
    expect(screen.queryByText('知识库可见范围')).toBeNull();
  });

  it('offers shared creation only on explicit selection by a content manager', async () => {
    const createSelf = vi.fn();
    const createShared = vi.fn().mockResolvedValue(baseFixture());
    sharedMock.useCreateKnowledgeBase.mockImplementation((scope: 'self' | 'tenant') => ({
      mutateAsync: scope === 'tenant' ? createShared : createSelf
    }));
    renderKnowledgeHub();
    fireEvent.click(screen.getByRole('button', { name: '新建知识库' }));
    const visibility = await screen.findByRole('combobox', { name: '知识库可见范围' });
    expect(screen.getByText('个人私有 · 仅自己可见')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('例如：产品使用手册'), {
      target: { value: '项目资料' }
    });
    fireEvent.mouseDown(visibility);
    fireEvent.click(await screen.findByText('企业共享 · 企业成员可见'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('知识库已创建');
    expect(createSelf).not.toHaveBeenCalled();
    expect(createShared).toHaveBeenCalledWith(
      expect.objectContaining({ name: '项目资料', visibility: 'tenant' })
    );
  });

  it('places the authorized create action in the empty knowledge catalog', async () => {
    sharedMock.useKnowledgeBases.mockReturnValue({ data: [], isLoading: false, error: null });
    renderKnowledgeHub();
    const create = screen.getByRole('button', { name: '新建知识库' });
    expect(create.closest('.content-state--fill')).toBeTruthy();
    expect(screen.queryByRole('list', { name: '文件列表' })).toBeNull();
    fireEvent.click(create);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('shows the guest empty state before sign-in', () => {
    state.signedIn = false;
    renderKnowledgeHub();
    expect(screen.getByText('登录后查看知识库')).toBeTruthy();
    expect(screen.queryByText('产品手册')).toBeNull();
    expect(screen.queryByRole('button', { name: '新建知识库' })).toBeNull();
  });

  it('shows the host-unavailable empty state when the knowledge feature is off', () => {
    state.knowledgeAvailable = false;
    renderKnowledgeHub();
    expect(
      screen.getByText('当前设备尚未接入团队知识库').closest('.content-state--fill')
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新建知识库' })).toBeNull();
    expect(screen.queryByText('产品手册')).toBeNull();
  });

  it('opens the detail view for a listed base', () => {
    renderKnowledgeHub('/knowledge?id=kb-1');
    expect(screen.getByRole('heading', { name: '产品手册' })).toBeTruthy();
    expect(screen.getByText('manual.md')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回知识库' }));
    expect(screen.queryByRole('heading', { name: '可访问的知识库' })).toBeNull();
  });

  it('surfaces a failed base status in the detail header, not only in settings', () => {
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') => ({
      data: scope === 'tenant' ? [baseFixture({ status: 'failed' })] : []
    }));
    renderKnowledgeHub('/knowledge?id=kb-1');
    // A base can be enabled yet still failed to provision; the header must not
    // present it as healthy by leaving status only in the settings tab.
    expect(screen.getAllByText(/失败/).length).toBeGreaterThan(0);
  });

  it('surfaces a failed base status in the mobile book cover too, matching the header', () => {
    state.mobile = true;
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') => ({
      data: scope === 'tenant' ? [baseFixture({ status: 'failed' })] : []
    }));
    renderKnowledgeHub('/knowledge?id=kb-1');
    // The desktop header shows provisioning/failed status; the mobile book cover
    // must keep it instead of only marking a disabled base.
    const cover = window.document.querySelector('.mobile-knowledge-book');
    expect(cover?.textContent).toContain('失败');
  });

  it('keeps the base description on the mobile book cover, matching the header', () => {
    state.mobile = true;
    renderKnowledgeHub('/knowledge?id=kb-1');
    // The desktop header shows base.description (KnowledgeBaseDetail.tsx); the
    // mobile book cover must not drop what the knowledge base is for.
    const cover = window.document.querySelector('.mobile-knowledge-book');
    expect(cover?.textContent).toContain('对外产品的使用手册');
  });

  it('falls back to the detail query for an unlisted base deep link', () => {
    sharedMock.useKnowledgeBases.mockImplementation(() => ({
      data: [],
      isLoading: false,
      error: null,
      refetch: vi.fn()
    }));
    sharedMock.useKnowledgeBase.mockImplementation(
      (scope: string, id: string, options?: { enabled?: boolean }) => {
        expect(scope).toBe('self');
        void id;
        void options;
        return { data: baseFixture({ visibility: 'private' }), isLoading: false, error: null };
      }
    );
    renderKnowledgeHub('/knowledge?id=kb-9&scope=self');
    expect(sharedMock.useKnowledgeBase).toHaveBeenCalledWith('self', 'kb-9', {
      enabled: true
    });
    expect(screen.getByText('manual.md')).toBeTruthy();
  });

  it('offers a way back when access to a linked knowledge base is denied', () => {
    sharedMock.useKnowledgeBase.mockReturnValue({
      data: baseFixture({ id: 'restricted' }),
      error: { status: 403 }
    });
    renderKnowledgeHub('/knowledge?id=restricted');
    expect(screen.getByText('无权读取知识库')).toBeTruthy();
    expect(screen.getByText('请联系知识库所有者确认访问权限。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回知识库' }));
    expect(screen.queryByText('无权读取知识库')).toBeNull();
  });

  it('keeps accessible results and retries the denied scope', () => {
    const retry = vi.fn();
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') =>
      scope === 'tenant'
        ? {
            data: [baseFixture({ id: 'restricted', name: '历史缓存' })],
            error: { status: 403 },
            refetch: retry
          }
        : { data: [baseFixture()] }
    );
    renderKnowledgeHub();
    expect(screen.getByText('产品手册')).toBeTruthy();
    expect(screen.queryByText('历史缓存')).toBeNull();
    expect(screen.getByText(/团队知识库 · 无权读取知识库/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('surfaces a retry notice when only one scope fails', () => {
    sharedMock.useKnowledgeBases.mockImplementation((scope: 'self' | 'tenant') => ({
      data: scope === 'tenant' ? [baseFixture()] : [],
      isLoading: false,
      error: scope === 'self' ? new Error('不可用') : null,
      refetch: vi.fn()
    }));
    renderKnowledgeHub();
    expect(screen.getByText('产品手册')).toBeTruthy();
    expect(screen.getByText('部分知识库暂时无法加载')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });
});
