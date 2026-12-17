import { App as AntdApp } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CodingAgentPage from './CodingAgentPage';

vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return {
    ...actual,
    useAuth: () => ({
      status: 'authenticated',
      user: { name: 'Tester' }
    })
  };
});
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return {
    ...actual,
    useAuthChallenge: () => ({
      loginOpen: false,
      requestLogin: vi.fn(),
      closeLogin: vi.fn()
    })
  };
});

const sharedMock = vi.hoisted(() => ({
  useCreateGatewayAPIKey: vi.fn(),
  useDeleteGatewayAPIKey: vi.fn(),
  useGatewayAPIKeys: vi.fn(),
  useGatewayKeyModels: vi.fn(),
  useRevokeGatewayAPIKey: vi.fn(),
  useSelfModels: vi.fn(),
  useSelfUsage: vi.fn()
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useCreateGatewayAPIKey: sharedMock.useCreateGatewayAPIKey,
    useDeleteGatewayAPIKey: sharedMock.useDeleteGatewayAPIKey,
    useGatewayAPIKeys: sharedMock.useGatewayAPIKeys,
    useGatewayKeyModels: sharedMock.useGatewayKeyModels,
    useRevokeGatewayAPIKey: sharedMock.useRevokeGatewayAPIKey,
    useSelfModels: sharedMock.useSelfModels,
    useSelfUsage: sharedMock.useSelfUsage
  };
});

describe('CodingAgentPage', () => {
  const createAPIKey = vi.fn();
  const deleteAPIKey = vi.fn();
  const writeText = vi.fn();

  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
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
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });

    window.localStorage.clear();
    createAPIKey.mockClear();
    deleteAPIKey.mockClear();
    writeText.mockClear();
    createAPIKey.mockResolvedValue(
      codingAgentKeyFixture({ id: 'key-created', name: 'Codex local', token: 'sk-new-coding-key' })
    );
    deleteAPIKey.mockResolvedValue(codingAgentKeyFixture({ id: 'key-1' }));
    writeText.mockResolvedValue(undefined);

    sharedMock.useSelfModels.mockReturnValue({
      data: [authorizedModelFixture()],
      isLoading: false
    });
    sharedMock.useGatewayKeyModels.mockReturnValue({
      data: [{ id: 'model-1', name: 'Qwen Plus', modelId: 'dashscope/qwen-plus' }],
      isLoading: false
    });
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [codingAgentKeyFixture()],
      isLoading: false
    });
    sharedMock.useSelfUsage.mockReturnValue({
      data: {
        byApiKey: [
          {
            id: 'key-1',
            label: 'key-1',
            requestCount: 3,
            promptTokens: 120,
            completionTokens: 80,
            totalTokens: 200,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 15,
            costByCurrency: [{ currency: 'CNY', costCents: 15 }]
          }
        ]
      },
      isLoading: false
    });
    sharedMock.useCreateGatewayAPIKey.mockReturnValue({
      mutateAsync: createAPIKey,
      isPending: false
    });
    sharedMock.useDeleteGatewayAPIKey.mockReturnValue({
      mutateAsync: deleteAPIKey,
      isPending: false,
      variables: undefined
    });
    sharedMock.useRevokeGatewayAPIKey.mockReturnValue({
      mutateAsync: deleteAPIKey,
      isPending: false,
      variables: undefined
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('points Coding Agent API key management to personal center', async () => {
    const locations: string[] = [];
    renderCodingAgent('/maas/coding-agent/config', locations);

    expect(screen.getByText(/在个人中心创建 API Key，选择需要调用的模型/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '前往个人中心' }));
    await waitFor(() => expect(locations.at(-1)).toBe('/profile/api-keys'));
  });

  it('keeps the coding-agent-api-keys anchor for legacy deep links', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    });
    renderCodingAgent('/maas/coding-agent/config#coding-agent-api-keys');

    await waitFor(() => {
      expect(document.getElementById('coding-agent-api-keys')).toBeTruthy();
      expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
    });
  });

  it('lets in-app tutorial jump links open API Keys in personal center', async () => {
    const locations: string[] = [];
    renderCodingAgent('/maas/coding-agent/codex', locations);

    const jump = await screen.findByRole('link', {
      name: '个人中心 → API Keys'
    });
    expect(jump.getAttribute('href')).toBe('/profile/api-keys');

    fireEvent.click(jump);
    await waitFor(() => expect(locations.at(-1)).toBe('/profile/api-keys'));
  });

  it('does not expose personal model-preference controls', async () => {
    renderCodingAgent('/maas/coding-agent/config');

    expect((await screen.findAllByText('API Key 与用量')).length).toBeGreaterThanOrEqual(2);
    // 用量必须按租户结算周期统计，与额度入账口径一致。
    expect(sharedMock.useSelfUsage).toHaveBeenCalledWith(
      { period: 'billing' },
      expect.objectContaining({ enabled: true })
    );
    expect(screen.getByText('本结算周期 API Key 用量')).toBeTruthy();
    expect(screen.queryByText('模型偏好')).toBeNull();
    expect(screen.queryByText('同步个人通用任务模型偏好')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('links to Coding Agent configuration docs before creating keys', async () => {
    renderCodingAgent('/maas/coding-agent/config');

    expect(screen.getByRole('link', { name: '配置文档' }).getAttribute('href')).toBe(
      '/docs/app/coding-agent'
    );
  });

  it('renders standalone tool documentation and copies placeholder snippets', async () => {
    const { container } = renderCodingAgent('/maas/coding-agent/codex');

    expect(await screen.findByText('Codex 文档')).toBeTruthy();
    expect(
      container.querySelectorAll('.coding-agent-tool-card .coding-agent-tool-logo').length
    ).toBe(0);
    expect(
      container.querySelectorAll('.coding-agent-doc-header .coding-agent-tool-logo').length
    ).toBe(1);
    expect(container.querySelectorAll('.coding-agent-doc-table').length).toBe(0);
    expect(container.querySelectorAll('.coding-agent-doc-markdown pre').length).toBeGreaterThan(3);
    expect(screen.queryByText('默认模型：Qwen Plus')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Codex 接入教程' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '准备平台参数' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '安装 Codex CLI' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '长期使用的 config.toml 配置' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '验证' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '常见问题' })).toBeTruthy();
    expect(screen.getByText('完整教程')).toBeTruthy();
    expect(container.querySelector('.coding-agent-doc-markdown')?.textContent).toContain(
      'env_key = "KEECO_MAAS_API_KEY"'
    );
    expect(screen.getAllByText(/macOS \/ Linux/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Windows 推荐使用/)).toBeTruthy();
    expect(screen.getAllByText(/npm install --global @openai\/codex/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/~\/.codex\/config\.toml/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/wire_api = "responses"/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/quota_exceeded/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/rate_limit_exceeded/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '复制配置示例' }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('model: <authorized-model-id>')
      )
    );
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('apiKeyEnv: KEECO_MAAS_API_KEY')
    );
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('# KeeCo / Codex'));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining(`responses_url = "${window.location.origin}/api/llm/v1/responses"`)
    );
    expect(writeText).not.toHaveBeenCalledWith(expect.stringContaining('qwen-plus'));
  });

  it('shows only authorized Responses-capable models in the Codex document', async () => {
    sharedMock.useGatewayKeyModels.mockReturnValue({
      data: [
        { id: 'model-1', name: 'GPT-5.3 Codex', modelId: 'sophnet/gpt-5.3-codex' },
        { id: 'model-2', name: 'GPT-5.5', modelId: 'sophnet/gpt-5.5' },
        { id: 'model-3', name: 'Claude Sonnet 4.6', modelId: 'sophnet/claude-sonnet-4-6' }
      ]
    });
    sharedMock.useSelfModels.mockReturnValue({
      data: [
        authorizedModelFixture({
          modelId: 'sophnet:gpt-5.3-codex',
          upstreamModelId: 'gpt-5.3-codex',
          displayName: 'GPT-5.3 Codex',
          codingAgentReady: true,
          nativeProtocols: ['openai.responses'],
          protocolCapabilities: {
            'openai.responses': { streaming: true, nonStreaming: true, tools: true }
          }
        }),
        authorizedModelFixture({
          id: 'model-2',
          modelId: 'custom-alias',
          upstreamModelId: 'gpt-5.5',
          displayName: 'GPT-5.5',
          codingAgentReady: undefined,
          nativeProtocols: ['openai.responses'],
          protocolCapabilities: {
            'openai.responses': { streaming: false, nonStreaming: true, tools: false }
          }
        }),
        authorizedModelFixture({
          id: 'model-3',
          modelId: 'sophnet:claude-sonnet-4-6',
          upstreamModelId: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          codingAgentReady: false,
          nativeProtocols: [],
          protocolCapabilities: {
            'anthropic.messages': { streaming: true, nonStreaming: true, tools: true }
          }
        })
      ],
      isLoading: false
    });

    renderCodingAgent('/maas/coding-agent/codex');

    const modelAlert = (await screen.findByText('当前可用于 Codex 的模型')).closest('.ant-alert');
    expect(modelAlert).toBeTruthy();
    expect(within(modelAlert as HTMLElement).getByText('GPT-5.3 Codex')).toBeTruthy();
    expect(within(modelAlert as HTMLElement).getByText('sophnet/gpt-5.3-codex')).toBeTruthy();
    expect(within(modelAlert as HTMLElement).getByText('GPT-5.5')).toBeTruthy();
    expect(within(modelAlert as HTMLElement).getByText('sophnet/gpt-5.5')).toBeTruthy();
    expect(within(modelAlert as HTMLElement).queryByText(/Claude Sonnet/)).toBeNull();
    expect(within(modelAlert as HTMLElement).queryByText(/sophnet\/claude/)).toBeNull();
  });

  it('renders the Sophnet-style additional coding tool documents', async () => {
    renderCodingAgent('/maas/coding-agent/codebuddy');

    expect(await screen.findByText('CodeBuddy 文档')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'CodeBuddy 接入教程' })).toBeTruthy();
    expect(screen.getAllByText(/models\.json/).length).toBeGreaterThan(0);
    expect(screen.getByText(/CodeBuddy 通常需要完整的 Chat Completions URL/)).toBeTruthy();

    cleanup();
    renderCodingAgent('/maas/coding-agent/cursor');
    expect(await screen.findByText('Cursor 文档')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Cursor 接入教程' })).toBeTruthy();
    expect(screen.getAllByText(/Override OpenAI Base URL/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Chat、Composer 或 Agent/)).toBeTruthy();

    cleanup();
    renderCodingAgent('/maas/coding-agent/qoder');
    expect(await screen.findByText('Qoder / Roo Code 文档')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Qoder / Roo Code 接入教程' })).toBeTruthy();
    expect(screen.getAllByText(/Roo Code/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Qoder 原生 Agent/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Auto-approve commands: off/)).toBeTruthy();
  });

  it('renders Claude Code documentation for the built-in Anthropic Messages gateway', async () => {
    const { container } = renderCodingAgent('/maas/coding-agent/claude-code');

    expect(await screen.findByText('Claude Code 文档')).toBeTruthy();
    expect(screen.getByText('dashscope/qwen-plus')).toBeTruthy();
    expect(
      screen.getAllByText(`${window.location.origin}/api/llm/anthropic`).length
    ).toBeGreaterThan(0);
    expect(container.textContent).toContain('Anthropic Messages 兼容入口');
    expect(container.textContent).toContain('count_tokens');
    expect(container.textContent).toContain('只用于预估');
    expect(container.textContent).toContain('settings.json');
    expect(container.textContent).toContain('优先于当前终端临时设置的同名环境变量');
    expect(container.textContent).toContain('chmod 600');
    expect(container.querySelector('.coding-agent-doc-markdown')?.textContent).toContain(
      'export ANTHROPIC_API_KEY="$KEECO_MAAS_API_KEY"'
    );
    expect(container.textContent).toContain('messages.1.tool_calls');
    expect(container.textContent).toContain('网关请求追踪');
    expect(container.textContent).toContain('只读分析');
    expect(container.textContent).toContain('修改并运行测试');

    fireEvent.click(screen.getByRole('button', { name: '复制配置示例' }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(
          `messagesUrl: ${window.location.origin}/api/llm/anthropic/v1/messages`
        )
      )
    );
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('export ANTHROPIC_API_KEY="$KEECO_MAAS_API_KEY"')
    );
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('export ANTHROPIC_DEFAULT_HAIKU_MODEL="<authorized-model-id>"')
    );
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('claude --settings'));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('billable usage is recorded by /v1/messages')
    );
    expect(writeText).not.toHaveBeenCalledWith(
      expect.stringContaining('anthropic-compatible-proxy')
    );
  });

  it('navigates between MaaS sections and the Coding Agent config from the rail', async () => {
    const locations: string[] = [];
    renderCodingAgent('/maas/coding-agent/codex', locations);

    const rail = screen.getByLabelText('MaaS 页面菜单');
    expect(within(rail).getByText('接入AI工具')).toBeTruthy();
    expect(within(rail).queryByRole('button', { name: 'Codex' })).toBeNull();
    expect(within(rail).queryByRole('button', { name: 'TRAE' })).toBeNull();
    expect(within(rail).queryByRole('button', { name: 'Coding Agent' })).toBeNull();

    fireEvent.click(within(rail).getByRole('button', { name: 'API Key 与用量' }));
    await waitFor(() => expect(locations.at(-1)).toBe('/maas/coding-agent?section=config'));

    fireEvent.click(within(rail).getByRole('button', { name: '调用接入' }));
    await waitFor(() => expect(locations.at(-1)).toBe('/maas#maas-access'));
  });

  it('scrolls to the API Key anchor when opening preferences with a hash', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    });

    renderCodingAgent('/maas/coding-agent/config#coding-agent-api-keys');

    await waitFor(() => {
      expect(document.getElementById('coding-agent-api-keys')).toBeTruthy();
      expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
    });
  });

  it('navigates back to the MaaS catalog from the Coding Agent rail', async () => {
    const locations: string[] = [];
    renderCodingAgent('/maas/coding-agent/codex', locations);

    fireEvent.click(
      within(screen.getByLabelText('MaaS 页面菜单')).getByRole('button', { name: '模型目录' })
    );

    await waitFor(() => expect(locations.at(-1)).toBe('/maas#maas-catalog'));
  });

  it('keeps the rail focused on navigation without a repeated demand card', () => {
    renderCodingAgent('/maas/coding-agent/config');
    const rail = screen.getByLabelText('MaaS 页面菜单');
    expect(within(rail).queryByRole('button', { name: '提交需求' })).toBeNull();
    expect(within(rail).getByRole('button', { name: 'API Key 与用量' })).toBeTruthy();
  });
});

function renderCodingAgent(path: string, locations?: string[]) {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={[path]}>
        {locations && <LocationProbe locations={locations} />}
        <Routes>
          <Route path="/maas/coding-agent" element={<CodingAgentPage />} />
          <Route path="/maas/coding-agent/:section" element={<CodingAgentPage />} />
          <Route path="/maas" element={<div>MaaS fallback</div>} />
          <Route path="/settings" element={<div>Settings</div>} />
        </Routes>
      </MemoryRouter>
    </AntdApp>
  );
}

function LocationProbe({ locations }: { locations: string[] }) {
  const location = useLocation();
  locations.push(`${location.pathname}${location.search}${location.hash}`);
  return null;
}

function authorizedModelFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'model-1',
    modelId: 'dashscope:qwen-plus',
    upstreamModelId: 'qwen-plus',
    displayName: 'Qwen Plus',
    modelTypes: ['文本生成'],
    modelFeatures: ['OpenAI-Compatible', 'tools'],
    contextLength: 128000,
    providerId: 'dashscope',
    providerName: '阿里云百炼',
    providerKind: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    codingAgentReady: true,
    nativeProtocols: ['openai.chat', 'openai.responses', 'anthropic.messages'],
    priceCurrency: 'CNY',
    inputPriceCurrency: 'CNY',
    outputPriceCurrency: 'CNY',
    cachePriceCurrency: 'CNY',
    inputPriceCentsPer1k: 1,
    outputPriceCentsPer1k: 2,
    cachePriceCentsPer1k: 0,
    implicitCacheHitPriceCentsPer1k: 0,
    explicitCacheReadPriceCentsPer1k: 0,
    explicitCacheCreate5mPriceCentsPer1k: 0,
    explicitCacheCreate1hPriceCentsPer1k: 0,
    ...overrides
  };
}

function codingAgentKeyFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'key-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    name: 'Coding Agent',
    modelScope: ['model-1'],
    recoverable: true,
    tokenPreview: 'sk-...gent',
    status: 'active',
    lastUsedAt: null,
    expiresAt: null,
    createdAt: '2026-07-01T10:00:00Z',
    updatedAt: '2026-07-01T10:00:00Z',
    ...overrides
  };
}
