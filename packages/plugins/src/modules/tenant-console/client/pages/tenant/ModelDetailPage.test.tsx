import { renderWithQueryClient } from '@keeco/shared/test/renderWithQueryClient';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntdApp, ConfigProvider, Form } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ModelDetailPage, { modalityText } from './ModelDetailPage';
import type { ProtocolRouteGraphVerifyResult } from '@keeco/shared/api';
import { installModelReferenceCatalog } from '@keeco/shared/modelReferences';
import { ModelNativeCapabilitiesFields } from '@keeco/components/advanced/ModelNativeCapabilitiesFields';

it('saves the chosen native search interface under its protocol without modifying other capabilities', async () => {
  const save = vi.fn();
  render(
    <Form
      onFinish={save}
      initialValues={{ protocolCapabilities: { 'openai.responses': { tools: true } } }}
    >
      <ModelNativeCapabilitiesFields />
      <button type="submit">保存搜索设置</button>
    </Form>
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'OpenAI Responses · 联网搜索' }));
  fireEvent.click(screen.getByText('Web Search'));
  fireEvent.click(screen.getByText('保存搜索设置'));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0]![0].protocolCapabilities['openai.responses'].webSearch).toBe(
    'web_search'
  );
  expect(screen.queryByText('File Search')).toBeNull();
  cleanup();
});

it('saves a ModelHub parameter DSL as structured protocol capability data', async () => {
  const save = vi.fn();
  render(
    <Form onFinish={save}>
      <ModelNativeCapabilitiesFields />
      <button type="submit">保存参数配置</button>
    </Form>
  );

  fireEvent.click(screen.getByText('模型参数 DSL'));
  const editors = await screen.findAllByRole('textbox', { name: '模型参数 DSL' });
  fireEvent.change(editors[0]!, {
    target: {
      value: JSON.stringify({
        revision: 'qwen-v1',
        controls: [
          {
            id: 'reasoning.effort',
            label: '思考强度',
            widget: 'select',
            options: [{ value: 'high', label: '高' }],
            bindings: [{ target: 'body', path: 'reasoning_effort' }]
          }
        ]
      })
    }
  });
  fireEvent.click(screen.getByText('保存参数配置'));

  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0]![0].protocolCapabilities['openai.chat'].parameterProfile.revision).toBe(
    'qwen-v1'
  );
  cleanup();
});

const checkSavedChatModel = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const updateCatalog = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const {
  catalogRows,
  providerRows,
  providerRouteRows,
  refetch,
  protocolRouteGraphData,
  saveGraph,
  verifyGraph
} = vi.hoisted(() => ({
  catalogRows: [] as Array<Record<string, unknown>>,
  providerRows: [] as Array<Record<string, unknown>>,
  providerRouteRows: [] as Array<Record<string, unknown>>,
  refetch: vi.fn(),
  saveGraph: vi.fn<(graph: unknown) => Promise<void>>().mockResolvedValue(undefined),
  verifyGraph: vi.fn(async (): Promise<ProtocolRouteGraphVerifyResult> => ({
    modelId: 'model-1',
    status: 'ok',
    failedCount: 0,
    okCount: 1,
    openEdgeCount: 1,
    edges: []
  })),
  protocolRouteGraphData: {
    modelId: 'model-1',
    protocols: [
      'openai.chat',
      'openai.responses',
      'anthropic.messages',
      'gemini.generate_content',
      'openai.embeddings',
      'ark.chat'
    ],
    edges: Array.from({ length: 36 }, (_, index) => ({
      ingressProtocol: [
        'openai.chat',
        'openai.responses',
        'anthropic.messages',
        'gemini.generate_content',
        'openai.embeddings',
        'ark.chat'
      ][Math.floor(index / 6)],
      upstreamProtocol: [
        'openai.chat',
        'openai.responses',
        'anthropic.messages',
        'gemini.generate_content',
        'openai.embeddings',
        'ark.chat'
      ][index % 6],
      strategy: index === 0 ? 'native' : 'reject'
    })),
    routing: {
      version: 1,
      strategy: 'priority',
      maxAttempts: 1,
      retryStatuses: [429],
      requiredTags: ['zone-a'],
      cooldownMs: 5_000
    }
  }
}));

vi.mock('@keeco/shared/auth', () => ({
  useCan: () => true,
  useAuth: () => ({ user: { tenantId: 'Tenant123456' } })
}));

vi.mock('@keeco/components/advanced', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/components/advanced')>();
  return {
    ...actual,
    ProtocolRouteGraphView: () => <div data-testid="protocol-route-graph-view" />
  };
});

vi.mock('@keeco/shared/hooks', () => ({
  useCatalog: () => ({
    data: catalogRows,
    isLoading: false,
    error: null,
    refetch
  }),
  useGrantedCatalogModel: () => ({ data: undefined, error: null, isLoading: false, refetch }),
  useGrants: () => ({ data: [], isLoading: false, error: null }),
  useModelSpecs: () => ({ data: [], isLoading: false, error: null }),
  useProtocolSpecs: () => ({ data: [], isLoading: false, error: null }),
  useProviderRoutes: () => ({ data: providerRouteRows, isLoading: false, error: null, refetch }),
  useProtocolRouteGraph: () => ({
    data: protocolRouteGraphData,
    dataUpdatedAt: 1,
    isSuccess: true,
    isLoading: false,
    error: null,
    refetch
  }),
  useProviders: () => ({ data: providerRows, isLoading: false, error: null, refetch }),
  useUpdateCatalog: () => ({ isPending: false, mutateAsync: updateCatalog }),
  useUpdateProtocolRouteGraph: () => ({ isPending: false, mutateAsync: saveGraph }),
  useVerifyProtocolRouteGraph: () => ({ isPending: false, mutateAsync: verifyGraph })
}));

vi.mock('@keeco/shared/modelReadiness', () => ({ checkSavedChatModel }));
describe('ModelDetailPage', () => {
  beforeEach(() => {
    updateCatalog.mockClear();
    saveGraph.mockClear();
    checkSavedChatModel.mockClear();
    verifyGraph.mockClear();
    catalogRows.length = 0;
    providerRows.length = 0;
    providerRouteRows.length = 0;
    protocolRouteGraphData.routing = {
      version: 1,
      strategy: 'priority',
      maxAttempts: 1,
      retryStatuses: [429],
      requiredTags: ['zone-a'],
      cooldownMs: 5_000
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    catalogRows.push({
      id: 'model-1',
      tenantId: 'Tenant123456',
      providerId: 'provider-1',
      modelId: 'gpt-test',
      upstreamModelId: 'gpt-test',
      upstreamModelName: 'GPT Test',
      baseModelName: 'GPT Test',
      displayName: 'GPT Test',
      modelTypes: ['chat'],
      modelFeatures: ['tools'],
      contextLength: 128000,
      modelSource: 'closed',
      priceCurrency: 'CNY',
      inputPriceCurrency: 'CNY',
      outputPriceCurrency: 'CNY',
      cachePriceCurrency: 'CNY',
      inputPriceCentsPer1k: 100,
      outputPriceCentsPer1k: 200,
      cachePriceCentsPer1k: 0,
      implicitCacheHitPriceCentsPer1k: 0,
      explicitCacheReadPriceCentsPer1k: 0,
      explicitCacheCreate5mPriceCentsPer1k: 0,
      explicitCacheCreate1hPriceCentsPer1k: 0,
      status: 'enabled'
    });
    providerRows.push({
      id: 'provider-1',
      name: 'OpenAI',
      providerKey: 'openai',
      baseUrl: 'https://api.openai.com',
      status: 'active'
    });
    providerRouteRows.push({
      modelId: 'model-1',
      providerId: 'provider-1',
      complianceTags: ['zone-a', 'zone-b']
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([1_048_576, null])('preserves context %s when renaming a channel', async (tokens) => {
    catalogRows[0]!.contextLength = tokens;
    renderWithQueryClient(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntdApp>
          <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
            <Routes>
              <Route path="/tenant/models" element={<ModelDetailPage />} />
            </Routes>
          </MemoryRouter>
        </AntdApp>
      </ConfigProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: '编辑渠道' }));
    const dialog = within(await screen.findByRole('dialog'));
    const name = await dialog.findByDisplayValue('GPT Test');
    fireEvent.change(name, { target: { value: 'Renamed' } });
    fireEvent.click(dialog.getByRole('button', { name: /保\s*存/ }));
    await waitFor(() => expect(updateCatalog).toHaveBeenCalledOnce());
    expect(updateCatalog.mock.calls[0]![0].body).toMatchObject({
      upstreamModelName: 'Renamed',
      contextLength: tokens ?? undefined
    });
  });

  it('renders a confirmation before disabling the selected model', async () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '停用模型' }));
    expect(await screen.findByRole('button', { name: '确认停用' })).toBeTruthy();
    const confirmation = within(screen.getByRole('dialog', { name: '停用模型' }));
    expect(confirmation.getByText('GPT Test')).toBeTruthy();
    expect(confirmation.getByText('OpenAI')).toBeTruthy();
    expect(confirmation.getByText(/状态变更将写入审计记录/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认停用' })).toBeNull());
  });

  it('renders three tabs and shows basic-info content by default', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    // Tabs are rendered
    expect(screen.getByRole('tab', { name: '基本信息' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '协议路由' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '价格' })).toBeTruthy();

    // Default tab (基本信息) shows model info sections
    expect(screen.getAllByText('GPT Test').length).toBeGreaterThan(0);
    expect(screen.getByText('渠道配置')).toBeTruthy();
    expect(screen.getByText('标准模型资产')).toBeTruthy();
    expect(screen.getByRole('button', { name: '编辑渠道' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '编辑资产信息' })).toBeTruthy();

    expect(screen.getByText('企业全员')).toBeTruthy();
    expect(screen.getAllByText('按授权').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/供应商/).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '查看请求' }).getAttribute('href')).toBe(
      '/tenant/traces?tid=Tenant123456&model=model-1'
    );
    expect(screen.getByRole('button', { name: '返回模型列表' })).toBeTruthy();

    expect(
      screen.queryByText('协议路由', { selector: 'h2, .ant-pro-card-title, [class*="section"]' })
    ).toBeNull();
    expect(screen.queryByText('Token 价格')).toBeNull();
  });

  it('names model tags in the UI language instead of leaking raw codes', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    expect(screen.getAllByText('对话 · 工具调用').length).toBeGreaterThan(0);
    expect(screen.queryByText('chat · tools')).toBeNull();
  });

  it('shows the release status of a matched model reference, not only a platform model spec', () => {
    installModelReferenceCatalog({
      version: 'test',
      verifiedAt: '',
      providers: [],
      models: [
        {
          id: 'gpt-test',
          providerId: 'openai',
          displayName: 'GPT Test',
          publisher: 'OpenAI',
          status: 'preview',
          modelSource: 'closed',
          modelIds: ['gpt-test'],
          defaultModelId: 'gpt-test',
          aliases: [],
          modelTypes: ['chat'],
          capabilities: ['tools'],
          modalities: ['text'],
          contextLength: 128000,
          description: '',
          strengths: [],
          pricingNote: '',
          docsUrl: '',
          sourceUrls: [],
          verifiedAt: ''
        }
      ]
    });
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    // The asset panel shows 发布状态 from a platform model spec; when only a
    // matched model reference exists (no platform spec), it must fall back to
    // the reference's status instead of leaving 发布状态 blank.
    expect(screen.getByText('发布状态')).toBeTruthy();
    expect(screen.getByText('预览')).toBeTruthy();
  });

  it('shows the context window of a matched model reference in the asset detail', () => {
    installModelReferenceCatalog({
      version: 'test',
      verifiedAt: '',
      providers: [],
      models: [
        {
          id: 'gpt-test',
          providerId: 'openai',
          displayName: 'GPT Test',
          publisher: 'OpenAI',
          status: 'stable',
          modelSource: 'closed',
          modelIds: ['gpt-test'],
          defaultModelId: 'gpt-test',
          aliases: [],
          modelTypes: ['chat'],
          capabilities: ['tools'],
          modalities: ['text'],
          contextLength: 200000,
          description: '',
          strengths: [],
          pricingNote: '',
          docsUrl: '',
          sourceUrls: [],
          verifiedAt: ''
        }
      ]
    });
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    // The asset detail renders 最大输出 from the matched model reference; it must
    // not drop the reference's context window (200K, distinct from the channel's
    // 128K) while leaving a purpose-built context-length label unused.
    expect(screen.getByText('200K Token')).toBeTruthy();
  });

  it('preserves a draft through a failed check and returns to the editable routing rules', async () => {
    verifyGraph.mockResolvedValueOnce({
      modelId: 'model-1',
      status: 'failed',
      openEdgeCount: 1,
      okCount: 0,
      failedCount: 1,
      edges: [
        {
          ingressProtocol: 'openai.chat',
          upstreamProtocol: 'openai.chat',
          strategy: 'native',
          status: 'failed',
          code: 'no_matching_channel',
          message: '没有匹配的启用通道。请检查所需标签。'
        }
      ]
    });
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter
          initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=protocol']}
        >
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.change(screen.getByRole('spinbutton', { name: '冷却时间' }), {
      target: { value: '45000' }
    });
    fireEvent.click(screen.getByRole('button', { name: '检查配置' }));
    expect(await screen.findByRole('heading', { name: '没有匹配的启用通道' })).toBeTruthy();
    expect(screen.getByText('zone-a')).toBeTruthy();
    expect(saveGraph).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '修改路由' }));
    expect((screen.getByRole('spinbutton', { name: '冷却时间' }) as HTMLInputElement).value).toBe(
      '45000'
    );
    expect(screen.getByText('有未保存修改')).toBeTruthy();
  });

  it('shows protocol-route section when protocol tab is active via URL', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter
          initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=protocol']}
        >
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    expect(screen.getByRole('table', { name: '协议路由' })).toBeTruthy();
    expect(screen.getAllByText('openai.chat').length).toBeGreaterThan(0);
    expect(screen.getByText('1 条开放路由 · 其余 35 组协议组合拒绝')).toBeTruthy();
    expect(screen.queryByText('渠道配置')).toBeNull();
    expect(screen.queryByText('Token 价格')).toBeNull();
  });

  it('saves weighted routing and retry limits through the existing graph management API', async () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter
          initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=protocol']}
        >
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '路由策略' }));
    fireEvent.click(screen.getByText('同优先级按权重分配'));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '最大尝试次数' }));
    fireEvent.click(screen.getByText('3', { selector: '.ant-select-item-option-content' }));
    expect(screen.getByText(/仅在供应商返回429且尚未输出内容时切换通道/)).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '重试状态码' }));
    fireEvent.click(screen.getByText('503', { selector: '.ant-select-item-option-content' }));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '必需标签' }));
    fireEvent.click(screen.getByText('zone-b', { selector: '.ant-select-item-option-content' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '冷却时间' }), {
      target: { value: '12000' }
    });
    expect(screen.getByText('有未保存修改')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存路由' }));
    await waitFor(() =>
      expect(saveGraph).toHaveBeenCalledWith(
        expect.objectContaining({
          modelId: 'model-1',
          edges: protocolRouteGraphData.edges,
          routing: expect.objectContaining({
            version: 1,
            strategy: 'weighted',
            maxAttempts: 3,
            retryStatuses: [429, 503],
            requiredTags: ['zone-a', 'zone-b'],
            cooldownMs: 12000
          })
        })
      )
    );
    expect(verifyGraph).toHaveBeenCalledWith(saveGraph.mock.calls[0]![0]);
    await waitFor(() =>
      expect(checkSavedChatModel).toHaveBeenCalledWith('model-1', expect.any(Function))
    );
    expect(checkSavedChatModel.mock.invocationCallOrder[0]).toBeGreaterThan(
      saveGraph.mock.invocationCallOrder[0]!
    );
  });

  it('keeps each original currency on narrow pricing rows, including a zero price', () => {
    Object.assign(catalogRows[0]!, {
      priceCurrency: 'USD',
      inputPriceCurrency: 'USD',
      outputPriceCurrency: 'CNY',
      cachePriceCurrency: 'USD',
      priceTiers: [
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 0,
          maxOutputTokens: null,
          inputPricePer1k: 0.0012345,
          outputPricePer1k: 0,
          implicitCacheHitPricePer1k: 0.003
        }
      ]
    });
    const { container } = renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=price']}>
          <ModelDetailPage />
        </MemoryRouter>
      </AntdApp>
    );
    expect(screen.getByText('美元 USD · $ / 人民币 CNY · 元')).toBeTruthy();
    const values = new Map(
      Array.from(container.querySelectorAll('.keeco-field'), (row) => [
        row.querySelector('dt')?.textContent,
        row.querySelector('dd')?.textContent
      ])
    );
    // 混合币种下各组价格仍带各自货币符号（$ / ￥）。
    expect(values.get('输入')).toBe('$1.2345/1M');
    expect(values.get('输出')).toBe('￥0.00/1M');
    expect(values.get('推理输出')).toBe('未配置');
  });

  it('shows price section when price tab is active via URL', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=price']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    expect(screen.getByRole('heading', { name: 'Token 价格' })).toBeTruthy();
    expect(screen.getByText('人民币 CNY · 元')).toBeTruthy();
    expect(screen.getByText('/ 百万 Token')).toBeTruthy();
    expect(screen.getByText('输入区间')).toBeTruthy();
    expect(screen.getByText('输出区间')).toBeTruthy();
    expect(screen.getByText('缓存创建')).toBeTruthy();
    expect(screen.getByRole('button', { name: '编辑价格' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '切换为千 Token' })).toBeTruthy();

    expect(screen.queryByText('渠道配置')).toBeNull();
    expect(screen.queryByRole('table', { name: '协议路由' })).toBeNull();
  });

  it('defaults to info tab for unknown section param values', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter
          initialEntries={['/tenant/models?tid=Tenant123456&id=model-1&section=unknown']}
        >
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    expect(screen.getByText('渠道配置')).toBeTruthy();
    expect(screen.queryByRole('table', { name: '协议路由' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Token 价格' })).toBeNull();
  });

  it('does not show 候选路由 anywhere', () => {
    renderWithQueryClient(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/models?tid=Tenant123456&id=model-1']}>
          <Routes>
            <Route path="/tenant/models" element={<ModelDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );
    expect(screen.queryByText('候选路由')).toBeNull();
  });
});

describe('modalityText', () => {
  it('names the document modality instead of its raw code', () => {
    expect(modalityText(['text', 'image', 'document'])).toBe('文本、图像、文档');
    expect(modalityText(['text', 'future_modality'])).toBe('文本、其他模态');
  });
});
