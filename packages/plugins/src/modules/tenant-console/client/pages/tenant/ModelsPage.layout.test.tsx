import { renderWithQueryClient as render } from '@keeco/shared/test/renderWithQueryClient';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import ModelsPage from './ModelsPage';

vi.mock('@keeco/shared/host/useHostFeature', () => ({ useHostFeature: vi.fn(() => true) }));

const {
  catalogRows,
  catalogQuery,
  modelSpecRows,
  mutation,
  providerRows,
  refetch,
  updateCatalogMutation,
  setDefaultMutation,
  grantsState,
  viewport
} = vi.hoisted(() => ({
  catalogRows: [] as Array<Record<string, unknown>>,
  catalogQuery: vi.fn(),
  modelSpecRows: [] as Array<Record<string, unknown>>,
  setDefaultMutation: vi.fn(),
  mutation: {
    isPending: false,
    mutateAsync: vi.fn()
  },
  providerRows: [] as Array<Record<string, unknown>>,
  refetch: vi.fn(),
  updateCatalogMutation: {
    isPending: false,
    mutateAsync: vi.fn(async (): Promise<void> => {
      return;
    })
  },
  grantsState: {
    data: [] as Array<Record<string, unknown>>,
    isLoading: false,
    error: null as unknown
  },
  viewport: { width: 375 }
}));

vi.mock('./ModelDetailPage', () => ({
  default: ({ modelId }: { modelId: string }) => <span>详情记录 {modelId}</span>
}));

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { tenantId: 'Tenant123456' } })
}));

vi.mock('@keeco/shared/hooks', () => ({
  useCatalog: () => ({ data: [], isLoading: false, error: null }),
  useCatalogDefault: () => ({ data: { modelCatalogId: null } }),
  useSetCatalogDefault: () => ({ mutateAsync: setDefaultMutation, isPending: false }),
  useCatalogTable: (params: unknown) => {
    catalogQuery(params);
    return {
      data: {
        data: catalogRows,
        pagination: { current: 1, pageSize: 10, total: catalogRows.length }
      },
      isLoading: false,
      error: null,
      refetch
    };
  },
  useCreateCatalog: () => mutation,
  useCreateGrant: () => mutation,
  useCreateProviderRoute: () => mutation,
  useDeleteCatalog: () => mutation,
  useDeleteGrant: () => mutation,
  useDeleteProviderRoute: () => mutation,
  useGrants: () => ({
    data: grantsState.data,
    isLoading: grantsState.isLoading,
    error: grantsState.error
  }),
  useModelSpecs: () => ({ data: modelSpecRows, isLoading: false, error: null }),
  useProtocolSpecs: () => ({ data: [], isLoading: false, error: null }),
  useProviderProtocolChecks: () => ({ data: [], isLoading: false, error: null }),
  useProviderRoutes: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch
  }),
  useProviders: () => ({ data: providerRows, isLoading: false, error: null }),
  useUpdateCatalog: () => updateCatalogMutation,
  useUpdateProviderRoute: () => mutation
}));

function normalizeText(value: string) {
  return value.replace(/\s+/g, '');
}

function queryButton(name: string, scope: ParentNode = document): HTMLButtonElement | null {
  const normalizedName = normalizeText(name);
  return (
    Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) =>
        normalizeText(button.getAttribute('aria-label') ?? '') === normalizedName ||
        normalizeText(button.textContent ?? '') === normalizedName
    ) ?? null
  );
}

function getButton(name: string, scope: ParentNode = document): HTMLButtonElement {
  const button = queryButton(name, scope);
  if (!button) {
    throw new Error(`Button not found: ${name}`);
  }
  return button;
}

function queryColumnHeader(name: string): HTMLTableCellElement | null {
  const normalizedName = normalizeText(name);
  return (
    Array.from(document.querySelectorAll<HTMLTableCellElement>('th')).find(
      (header) => normalizeText(header.textContent ?? '') === normalizedName
    ) ?? null
  );
}

function getColumnHeader(name: string): HTMLTableCellElement {
  const header = queryColumnHeader(name);
  if (!header) {
    throw new Error(`Column header not found: ${name}`);
  }
  return header;
}

function queryDialog(title: string): HTMLElement | null {
  const normalizedTitle = normalizeText(title);
  const titleElement = Array.from(document.querySelectorAll<HTMLElement>('.ant-modal-title')).find(
    (element) => normalizeText(element.textContent ?? '') === normalizedTitle
  );
  return titleElement?.closest<HTMLElement>('[role="dialog"]') ?? null;
}

async function findDialog(title: string): Promise<HTMLElement> {
  return waitFor(() => {
    const dialog = queryDialog(title);
    if (!dialog) {
      throw new Error(`Dialog not found: ${title}`);
    }
    return dialog;
  });
}

describe('ModelsPage layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useHostFeature).mockReturnValue(true);
    updateCatalogMutation.mutateAsync.mockReset();
    updateCatalogMutation.mutateAsync.mockResolvedValue(undefined);
    catalogRows.length = 0;
    modelSpecRows.length = 0;
    providerRows.length = 0;
    grantsState.data = [];
    grantsState.isLoading = false;
    grantsState.error = null;
    viewport.width = 375;
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: matchesViewport(query, viewport.width),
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
    vi.stubGlobal('open', vi.fn());
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => getComputedStyle(element));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('restores URL filters into the actual catalog query and clears them on reset', async () => {
    viewport.width = 1440;
    render(
      <AntdApp>
        <MemoryRouter
          initialEntries={[
            '/tenant/models?tid=Tenant123456&q=GPT&status=disabled&modelSource=open&page=2&pageSize=20&sort=displayName&order=asc'
          ]}
        >
          <Routes>
            <Route path="/tenant/models" element={<ModelsPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    await waitFor(() =>
      expect(catalogQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({
          search: 'GPT',
          status: 'disabled',
          modelSource: 'open',
          page: 2,
          pageSize: 20
        })
      )
    );
    expect(getColumnHeader('模型').getAttribute('aria-sort')).toBe('ascending');
    expect(screen.getByDisplayValue('GPT')).toBeTruthy();
    fireEvent.click(getButton('清除筛选'));
    await waitFor(() =>
      expect(catalogQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({
          search: undefined,
          status: undefined,
          modelSource: undefined,
          page: 1,
          pageSize: 20
        })
      )
    );
  });

  it('keeps a status change while the typed model search is pending', async () => {
    viewport.width = 1440;
    renderModelsPage();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索名称、调用标识或供应商' }), {
      target: { value: 'qwen' }
    });
    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    await waitFor(() =>
      expect(catalogQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'qwen', status: 'disabled', page: 1 })
      )
    );
    await waitFor(() => expect(getButton('清除筛选')).toBeTruthy());
  });

  it('sets a library default from the model row without editing user preferences', async () => {
    viewport.width = 1440;
    const model = catalogFixture();
    catalogRows.push(model);
    renderModelsPage();
    fireEvent.click(getButton('更多'));
    fireEvent.click(await screen.findByText('设为默认'));
    await waitFor(() => expect(setDefaultMutation).toHaveBeenCalledWith(model.id));
  });

  it('uses one concise ProTable workspace without decorative metrics', () => {
    viewport.width = 1440;
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelsPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    expect(document.querySelector('.tenant-models-page')).toBeTruthy();
    expect(document.querySelector('.data-pro-table')).toBeTruthy();
    expect(document.querySelector('.ant-pro-table')).toBeTruthy();
    expect(getButton('新增模型')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: '来源' })).toBeNull();
    fireEvent.click(getButton('筛选与明细'));
    expect(screen.getByRole('combobox', { name: '来源' })).toBeTruthy();
    expect(document.querySelector('.ant-pro-table-search')).toBeNull();
    expect(queryColumnHeader('协议验证')).toBeNull();
    expect(screen.queryByText('模型总数')).toBeNull();
    expect(screen.queryByText('已启用模型')).toBeNull();
  });

  it('links the five-column catalog summary to its supplier and retains detailed controls', () => {
    viewport.width = 1440;
    catalogRows.push(catalogFixture());
    providerRows.push({
      id: 'Provider1234',
      name: '示例供应商',
      providerKey: 'example',
      status: 'active'
    });
    renderModelsPage();

    expect(
      Array.from(document.querySelectorAll('thead th'), (header) => header.textContent)
    ).toEqual(['模型', '供应商', '能力', '企业全员', '状态']);
    expect(screen.getByRole('link', { name: '示例供应商' }).getAttribute('href')).toBe(
      '/tenant/endpoints?tid=Tenant123456&provider=Provider1234'
    );
    expect(screen.getByText('当前显示 1 条记录')).toBeTruthy();
    fireEvent.click(getButton('筛选与明细'));
    expect(getColumnHeader('状态')).toBeTruthy();
    expect(getColumnHeader('企业全员')).toBeTruthy();
    expect(queryColumnHeader('来源')).toBeNull();
    expect(screen.getByRole('combobox', { name: '来源' })).toBeTruthy();

    expect(getButton('编辑')).toBeTruthy();
    expect(queryButton('查看模型 GLM-5 的网关请求')).toBeNull();
    expect(queryButton('协议探测')).toBeNull();
    expect(queryButton('候选路由')).toBeNull();
    expect(getButton('更多')).toBeTruthy();
  });

  it.each([
    {
      width: 390,
      visible: ['模型', '状态', '操作'],
      hidden: ['供应商', '能力', '上下文', 'Token 价格', '企业全员', '来源'],
      visibleActions: ['编辑'],
      overflowActions: ['查看模型 GLM-5 的网关请求', '删除']
    },
    {
      width: 768,
      visible: ['模型', '供应商', '能力', '上下文', 'Token 价格', '状态', '企业全员', '操作'],
      hidden: ['来源'],
      visibleActions: ['编辑'],
      overflowActions: ['查看模型 GLM-5 的网关请求', '删除']
    },
    {
      width: 1024,
      visible: ['模型', '供应商', '能力', '上下文', 'Token 价格', '状态', '企业全员', '操作'],
      hidden: ['来源'],
      visibleActions: ['编辑'],
      overflowActions: ['查看模型 GLM-5 的网关请求', '删除']
    },
    {
      width: 1440,
      visible: ['模型', '供应商', '能力', '上下文', 'Token 价格', '状态', '企业全员', '操作'],
      hidden: ['来源'],
      visibleActions: ['编辑'],
      overflowActions: ['查看模型 GLM-5 的网关请求', '删除']
    }
  ])(
    'keeps overflow inside ProTable at $width px',
    ({ width, visible, hidden, visibleActions, overflowActions }) => {
      viewport.width = width;
      catalogRows.push(catalogFixture());
      renderModelsPage();
      if (width >= 768) fireEvent.click(getButton('筛选与明细'));

      for (const column of visible) {
        expect(getColumnHeader(column)).toBeTruthy();
      }
      for (const column of hidden) {
        expect(queryColumnHeader(column)).toBeNull();
      }
      for (const action of visibleActions) {
        expect(getButton(action)).toBeTruthy();
      }
      for (const action of overflowActions) {
        expect(queryButton(action)).toBeNull();
      }
      expect(getButton('更多')).toBeTruthy();
      if (width < 768) {
        expect(document.querySelector('.model-row-facts')).toBeTruthy();
      }

      const tableScroller = document.querySelector<HTMLElement>(
        '.tenant-models-table .ant-table-body, .tenant-models-table .ant-table-content'
      );
      const table = tableScroller?.querySelector<HTMLTableElement>('table');
      expect(table?.style.tableLayout).toBe('auto');
      expect(tableScroller?.style.overflowX).toBe('auto');
      expect(document.querySelector<HTMLElement>('.tenant-models-page')?.style.overflowX).toBe('');
    }
  );

  it('constrains the page grid and keeps all row actions on one line', () => {
    viewport.width = 390;
    catalogRows.push(catalogFixture());
    renderModelsPage();

    const page = document.querySelector<HTMLElement>('.tenant-models-page');
    const actions = document.querySelector<HTMLElement>(
      '.tenant-models-table .tm-table-action-group'
    );

    expect(page).toBeTruthy();
    expect(window.getComputedStyle(page!).gridTemplateColumns).toBe('minmax(0, 1fr)');
    expect(actions?.classList.contains('tenant-model-row-actions')).toBe(true);
    expect(window.getComputedStyle(actions!).flexWrap).toBe('nowrap');
    expect(window.getComputedStyle(actions!).maxWidth).toBe('none');
  });

  it('keeps primary prices visible and constrains secondary price details', async () => {
    viewport.width = 1440;
    providerRows.push({
      id: 'Provider1234',
      tenantId: 'Tenant123456',
      providerKey: 'zai',
      name: 'Z.AI',
      baseUrl: 'https://api.z.ai',
      rpmLimit: 0,
      tpmLimit: 0,
      status: 'active',
      hasCredential: true,
      credentialStatus: 'ok'
    });
    catalogRows.push(catalogFixture());

    renderModelsPage();
    fireEvent.click(getButton('筛选与明细'));

    expect(screen.getByText('输入')).toBeTruthy();
    expect(screen.getByText('输出')).toBeTruthy();
    expect(getButton('切换为千 Token')).toBeTruthy();
    const detailButton = getButton('价格详情');
    fireEvent.click(detailButton);

    expect(await screen.findByText('隐式缓存命中')).toBeTruthy();
    const pricePopover = document.querySelector<HTMLElement>('.model-price-popover');
    expect(pricePopover).toBeTruthy();
    expect(pricePopover?.style.width).toBe('320px');
  });

  it('keeps an enabled status server-backed when confirmation is cancelled', async () => {
    viewport.width = 1440;
    catalogRows.push(catalogFixture());
    renderModelsPage();

    expect(statusText('GLM-5').textContent).toBe('启用');

    fireEvent.click(getButton('更多'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '停用' }));
    const dialog = await findDialog('停用模型 GLM-5?');
    expect(updateCatalogMutation.mutateAsync).not.toHaveBeenCalled();
    expect(statusText('GLM-5').textContent).toBe('启用');

    fireEvent.click(getButton('取消', dialog));
    await waitFor(() => expect(queryDialog('停用模型 GLM-5?')).toBeNull());
    expect(updateCatalogMutation.mutateAsync).not.toHaveBeenCalled();
    expect(statusText('GLM-5').textContent).toBe('启用');
  });

  it.each([
    {
      status: 'enabled',
      currentLabel: '已启用',
      action: '停用',
      nextStatus: 'disabled',
      checked: 'true'
    },
    {
      status: 'disabled',
      currentLabel: '已停用',
      action: '启用',
      nextStatus: 'enabled',
      checked: 'false'
    }
  ] as const)(
    'confirms $action before sending status $nextStatus',
    async ({ status, action, nextStatus }) => {
      viewport.width = 1440;
      catalogRows.push(catalogFixture({ status }));
      renderModelsPage();

      expect(statusText('GLM-5').textContent).toBe(status === 'enabled' ? '启用' : '停用');

      fireEvent.click(getButton('更多'));
      fireEvent.click(await screen.findByRole('menuitem', { name: action }));
      const dialog = await findDialog(`${action}模型 GLM-5?`);
      expect(updateCatalogMutation.mutateAsync).not.toHaveBeenCalled();

      fireEvent.click(getButton(`确认${action}`, dialog));
      await waitFor(() =>
        expect(updateCatalogMutation.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'Catalog1234',
            body: expect.objectContaining({ status: nextStatus })
          })
        )
      );
      expect(statusText('GLM-5').textContent).toBe(status === 'enabled' ? '启用' : '停用');
    }
  );

  it('keeps the server-backed state and reports a failed status update', async () => {
    viewport.width = 1440;
    catalogRows.push(catalogFixture());
    updateCatalogMutation.mutateAsync.mockRejectedValueOnce(new Error('状态接口失败'));
    renderModelsPage();

    fireEvent.click(getButton('更多'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '停用' }));
    const dialog = await findDialog('停用模型 GLM-5?');
    fireEvent.click(getButton('确认停用', dialog));

    expect(await screen.findByText('状态接口失败')).toBeTruthy();
    expect(statusText('GLM-5').textContent).toBe('启用');
  });

  it('shows status loading only on the model being updated', async () => {
    viewport.width = 1440;
    catalogRows.push(
      catalogFixture(),
      catalogFixture({
        id: 'Catalog5678',
        displayName: 'GLM-4',
        modelId: 'glm-4',
        status: 'disabled'
      })
    );
    let releaseUpdate: (() => void) | undefined;
    updateCatalogMutation.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        })
    );
    renderModelsPage();

    fireEvent.click(getButton('更多'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '停用' }));
    const dialog = await findDialog('停用模型 GLM-5?');
    fireEvent.click(getButton('确认停用', dialog));

    await waitFor(() => expect(statusText('GLM-5').getAttribute('aria-busy')).toBe('true'));
    expect(statusText('GLM-4').getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      releaseUpdate?.();
    });
    await waitFor(() => expect(statusText('GLM-5').getAttribute('aria-busy')).toBe('false'));
  });

  it('prioritizes essential columns and actions on narrow screens', () => {
    catalogRows.push(catalogFixture());
    renderModelsPage();

    expect(document.querySelector('.ant-table-cell-fix-left')).toBeNull();
    expect(document.querySelector('.ant-table-cell-fix-right')).toBeNull();
    expect(getColumnHeader('模型')).toBeTruthy();
    expect(getColumnHeader('状态')).toBeTruthy();
    expect(getColumnHeader('操作')).toBeTruthy();
    expect(queryColumnHeader('能力')).toBeNull();
    expect(queryColumnHeader('协议验证')).toBeNull();
    expect(document.querySelector('.model-row-facts')).toBeTruthy();
    expect(getButton('新增模型').closest('.keeco-page-header')).toBeTruthy();
    fireEvent.click(getButton('筛选'));
    expect(getButton('切换为千 Token')).toBeTruthy();
    expect(queryButton('更多页面操作')).toBeNull();
    expect(getButton('编辑')).toBeTruthy();
    expect(getButton('更多')).toBeTruthy();
    expect(queryButton('候选路由')).toBeNull();
  });

  it('adds business context progressively on tablet screens', () => {
    viewport.width = 900;
    catalogRows.push(catalogFixture());
    renderModelsPage();
    fireEvent.click(getButton('筛选与明细'));

    expect(document.querySelector('.ant-table-cell-fix-left')).toBeNull();
    expect(document.querySelector('.ant-table-cell-fix-right')).toBeNull();
    expect(getColumnHeader('供应商')).toBeTruthy();
    expect(getColumnHeader('Token 价格')).toBeTruthy();
    expect(getColumnHeader('能力')).toBeTruthy();
    expect(getColumnHeader('企业全员')).toBeTruthy();
    expect(queryColumnHeader('协议验证')).toBeNull();
    expect(getButton('切换为千 Token')).toBeTruthy();
    expect(queryButton('更多页面操作')).toBeNull();
    expect(getButton('编辑')).toBeTruthy();
    expect(queryButton('查看模型 GLM-5 的网关请求')).toBeNull();
    expect(queryButton('候选路由')).toBeNull();
    expect(getButton('更多')).toBeTruthy();
  });

  it('opens the selected model in the detail drawer when a row is clicked', async () => {
    catalogRows.push(catalogFixture());
    renderModelsPage();
    fireEvent.click(screen.getByText('GLM-5').closest('tr')!);
    expect(await screen.findByText('详情记录 Catalog1234')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '模型详情' })).toBeTruthy();
  });

  it('preserves the model binding and features on a host without the community hub', async () => {
    vi.mocked(useHostFeature).mockImplementation((key) => key !== 'communityModelHub');
    catalogRows.push(catalogFixture({ name: 'GLM-5', status: 'disabled' }));
    providerRows.push({ id: 'Provider1234', name: 'Z.AI', providerKey: 'zai', status: 'active' });
    renderModelsPage();
    fireEvent.click(getButton('编辑'));
    const dialog = await findDialog('编辑渠道模型');
    expect(screen.queryByLabelText('标准模型资产')).toBeNull();
    fireEvent.change(screen.getByLabelText('显示名称', { exact: true }), {
      target: { value: '渠道 A' }
    });
    fireEvent.click(getButton('保存', dialog));
    await waitFor(() => expect(updateCatalogMutation.mutateAsync).toHaveBeenCalledOnce());
    expect(updateCatalogMutation.mutateAsync).toHaveBeenCalledWith({
      id: 'Catalog1234',
      body: expect.objectContaining({
        modelSpecId: 'zai/glm-5',
        name: '渠道 A',
        modelTypes: ['推理模型'],
        modelFeatures: ['工具调用'],
        contextLength: 131_072
      })
    });
  });

  it.each([null, 131_072])('preserves mixed pricing and context %s', async (contextLength) => {
    const pricing = {
      'openai.images.generations': { unit: 'image', pricePerUnit: '0.02', reserveTokens: 1024 }
    };
    catalogRows.push(
      catalogFixture({
        name: 'GLM-5',
        priceCurrency: 'USD',
        inputPriceCurrency: 'USD',
        outputPriceCurrency: 'CNY',
        cachePriceCurrency: 'USD',
        contextLength,
        priceTiers: [
          { minInputTokens: 0, maxInputTokens: 32000, implicitCacheHitPricePer1k: 0 },
          { minInputTokens: 32000, outputPricePer1k: 0.035 }
        ],
        i18n: {
          defaultLocale: 'zh-CN',
          translations: {
            'zh-CN': { name: '中文模型', description: '中文描述' },
            en: { name: 'Original English model', description: 'English description' }
          }
        },
        webSearchEnabled: false,
        inferencePricing: pricing
      })
    );
    modelSpecRows.push({
      id: 'zai/glm-5',
      vendor: 'zai',
      publisher: 'Z.AI',
      officialName: 'GLM-5',
      baseModelName: 'GLM-5',
      displayName: 'GLM-5',
      modelTypes: ['多模态'],
      modelFeatures: ['Tools'],
      modalities: ['text', 'image'],
      contextWindow: 131072,
      maxOutputTokens: 65536,
      modelSource: 'closed',
      status: 'stable',
      builtin: false,
      protocolCapabilities: { 'openai.images.generations': { nonStreaming: true } }
    });
    providerRows.push({ id: 'Provider1234', name: 'Z.AI', providerKey: 'zai', status: 'active' });
    renderModelsPage();
    fireEvent.click(getButton('编辑'));
    const dialog = await findDialog('编辑渠道模型');
    const policy = screen.getByLabelText('允许模型原生联网搜索');
    expect(policy.getAttribute('aria-checked')).toBe('false');
    expect(
      document.querySelector('[id$="_inferencePricing_openai.images.generations_unit"]')
    ).toBeTruthy();
    fireEvent.click(policy);
    expect(screen.getByLabelText('显示名称', { exact: true })).toHaveProperty('value', 'GLM-5');
    expect(screen.getByLabelText('显示名称 · 简体中文')).toHaveProperty('value', '中文模型');
    fireEvent.click(screen.getByRole('tab', { name: 'English' }));
    expect(screen.getByLabelText('显示名称 · English')).toHaveProperty(
      'value',
      'Original English model'
    );
    fireEvent.change(screen.getByLabelText('显示名称 · English'), {
      target: { value: 'English model' }
    });
    fireEvent.click(getButton('保存', dialog));
    await waitFor(() => expect(updateCatalogMutation.mutateAsync).toHaveBeenCalledOnce());
    expect(updateCatalogMutation.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'Catalog1234',
        body: expect.objectContaining({
          name: 'GLM-5',
          i18n: {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': { name: '中文模型', description: '中文描述' },
              en: { name: 'English model', description: 'English description' }
            }
          },
          webSearchEnabled: true,
          contextLength: contextLength ?? undefined,
          pricing: expect.objectContaining({
            inferencePricing: pricing,
            inputCurrency: 'USD',
            outputCurrency: 'CNY',
            cacheCurrency: 'USD',
            priceTiers: [
              expect.objectContaining({ implicitCacheHitPricePer1k: 0 }),
              expect.objectContaining({
                outputPricePer1k: 0.035,
                reasoningOutputPricePer1k: undefined
              })
            ]
          })
        })
      })
    );
  });

  it('shows读取失败 in the企业全员 column when the grants query fails', () => {
    viewport.width = 1024;
    grantsState.data = [];
    grantsState.isLoading = false;
    grantsState.error = new Error('权限接口不可用');
    catalogRows.push(catalogFixture());
    renderModelsPage();

    expect(getColumnHeader('企业全员')).toBeTruthy();
    expect(document.querySelector('button[role="switch"]')).toBeNull();
    expect(screen.getAllByText('读取失败').length).toBeGreaterThan(0);
  });
});

function statusText(name: string) {
  const status = document.querySelector<HTMLElement>(`[aria-label="${name} 状态"]`);
  if (!status) throw new Error(`Status not found: ${name}`);
  return status;
}

function catalogFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'Catalog1234',
    tenantId: 'Tenant123456',
    providerId: 'Provider1234',
    modelSpecId: 'zai/glm-5',
    modelId: 'glm-5',
    upstreamModelId: 'glm-5',
    upstreamModelName: 'GLM-5',
    baseModelName: 'GLM-5',
    displayName: 'GLM-5',
    modelVendor: 'Z.AI',
    modelTypes: ['推理模型'],
    modelFeatures: ['工具调用'],
    contextLength: 131_072,
    modelSource: 'closed',
    priceCurrency: 'CNY',
    inputPriceCurrency: 'CNY',
    outputPriceCurrency: 'CNY',
    cachePriceCurrency: 'CNY',
    inputPriceCentsPer1k: 1,
    outputPriceCentsPer1k: 2,
    cachePriceCentsPer1k: 0.2,
    implicitCacheHitPriceCentsPer1k: 0.2,
    explicitCacheReadPriceCentsPer1k: 0.3,
    explicitCacheCreate5mPriceCentsPer1k: 0.4,
    explicitCacheCreate1hPriceCentsPer1k: 0,
    inputPricePer1k: 0.01,
    outputPricePer1k: 0.02,
    implicitCacheHitPricePer1k: 0.002,
    explicitCacheReadPricePer1k: 0.003,
    cacheCreationPricePer1k: 0.004,
    reasoningOutputPricePer1k: 0.005,
    imageOutputPricePer1k: 0.006,
    maxOutputTokens: 65_536,
    status: 'enabled',
    ...overrides
  };
}

function renderModelsPage() {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456']}>
        <Routes>
          <Route path="/tenant/models" element={<ModelsPage />} />
        </Routes>
      </MemoryRouter>
    </AntdApp>
  );
}

function matchesViewport(query: string, width: number) {
  const minWidth = query.match(/min-width:\s*(\d+)px/);
  const maxWidth = query.match(/max-width:\s*(\d+)px/);
  if (minWidth && width < Number(minWidth[1])) return false;
  if (maxWidth && width > Number(maxWidth[1])) return false;
  return true;
}
