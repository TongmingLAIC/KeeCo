import { App as AntdApp } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayRequestTrace } from '@keeco/shared/api';
import GatewayRequestTracesPage from './GatewayRequestTracesPage';
import GatewayRequestsRedirect from './GatewayRequestsRedirect';
import SpanDetailPage from './SpanDetailPage';
import TraceDetailPage from './TraceDetailPage';

const hookMocks = vi.hoisted(() => ({
  useGatewayLLMContext: vi.fn(),
  useGatewayRequestTrace: vi.fn(),
  useGatewayRequestTraces: vi.fn(),
  useGatewayRequestTraceStatistics: vi.fn()
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useGatewayLLMContext: hookMocks.useGatewayLLMContext,
    useGatewayRequestTrace: hookMocks.useGatewayRequestTrace,
    useGatewayRequestTraces: hookMocks.useGatewayRequestTraces,
    useGatewayRequestTraceStatistics: hookMocks.useGatewayRequestTraceStatistics
  };
});

const trace: GatewayRequestTrace = {
  requestId: '20260715123456requesttrace',
  traceId: '0123456789abcdef0123456789abcdef',
  tenantId: 'tenant-a',
  userId: 'user-a',
  userDisplayName: '测试用户',
  clientId: 'key-a',
  clientKind: 'coding_agent',
  clientLabel: 'Coding Agent Key',
  clientApp: 'codex',
  clientDetection: 'user_agent',
  applicationId: 'key-a',
  appKind: 'coding_agent',
  callerType: '',
  agentId: '',
  operation: 'chat.completions',
  streaming: true,
  provider: 'openai',
  platformModel: 'gpt-5',
  status: 'succeeded',
  stage: 'completed',
  statusCode: 200,
  promptTokens: 12,
  completionTokens: 8,
  totalTokens: 20,
  cachedTokens: 0,
  implicitCacheHitTokens: 0,
  explicitCacheReadTokens: 0,
  explicitCacheCreate5mTokens: 0,
  explicitCacheCreate1hTokens: 0,
  costCents: 1,
  costCurrency: 'CNY',
  latencyMs: 0,
  createdAt: '2026-07-15T04:34:56Z',
  updatedAt: '2026-07-15T04:34:58Z',
  completedAt: '2026-07-15T04:34:58Z'
};

const legacyApiTrace: GatewayRequestTrace = {
  ...trace,
  requestId: '20260715123457legacyapitrace',
  traceId: '1123456789abcdef0123456789abcdef',
  clientId: 'key-api',
  clientKind: 'api_key',
  clientLabel: '订单服务密钥',
  appKind: 'api_key',
  callerType: 'api_agent',
  agentId: 'api_agent',
  agentName: 'API 调用',
  callerName: 'API 调用'
};

const baseAgentTrace: GatewayRequestTrace = {
  ...trace,
  requestId: '20260715123458baseagenttrace',
  traceId: '2123456789abcdef0123456789abcdef',
  clientId: 'key-base-agent',
  clientKind: 'api_key',
  clientLabel: 'BaseAgent 接入凭据',
  clientApp: 'app',
  applicationId: 'key-base-agent',
  appKind: 'api_key',
  callerType: 'tl_agent',
  agentId: 'tenant-agent-base',
  agentName: 'BaseAgent',
  callerName: 'BaseAgent',
  callerRuntime: 'builtin_page'
};

function renderPage(initialEntry = '/tenant/traces?tid=TenantA&page=3&pageSize=20') {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/tenant/traces" element={<GatewayRequestTracesPage />} />
          <Route path="/tenant/traces/span" element={<SpanDetailPage />} />
          <Route path="/tenant/traces/detail" element={<TraceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </AntdApp>
  );
}

function getElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) {
    throw new Error(`Element not found: ${selector}`);
  }
  return element;
}

function getRoleElement(scope: ParentNode, role: 'button' | 'tab', name: string): HTMLElement {
  const normalizedName = name.replace(/\s+/g, '');
  const selector = role === 'button' ? 'button, [role="button"]' : '[role="tab"]';
  const element = Array.from(scope.querySelectorAll<HTMLElement>(selector)).find(
    (candidate) =>
      candidate.getAttribute('aria-label')?.replace(/\s+/g, '') === normalizedName ||
      candidate.textContent?.replace(/\s+/g, '') === normalizedName
  );
  if (!element) {
    throw new Error(`${role} not found: ${name}`);
  }
  return element;
}

describe('GatewayRequestTracesPage', () => {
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
    hookMocks.useGatewayRequestTraces.mockReturnValue({
      data: {
        data: [trace, legacyApiTrace, baseAgentTrace],
        pagination: { current: 3, pageSize: 20, total: 57 }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayRequestTraceStatistics.mockReturnValue({
      data: {
        totals: {
          requestCount: 57,
          succeededCount: 50,
          failedCount: 7,
          successRate: 50 / 57,
          avgLatencyMs: 1200,
          avgFirstChunkLatencyMs: 200,
          totalTokens: 1000,
          costCents: 12,
          costCurrency: 'CNY',
          abnormalCount: 7
        },
        trend: [],
        byStatus: []
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: undefined,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayLLMContext.mockReturnValue({
      data: undefined,
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each(['list', 'statistics'])('hides cached rows and totals when %s is forbidden', (denied) => {
    const hook =
      denied === 'list'
        ? hookMocks.useGatewayRequestTraces
        : hookMocks.useGatewayRequestTraceStatistics;
    hook.mockReturnValue({ ...hook(), error: { status: 403 } });
    renderPage();
    expect(screen.getByText('没有查看企业模型请求的权限')).toBeTruthy();
    expect(screen.queryByText('请求数')).toBeNull();
    expect(screen.queryByText('Coding Agent')).toBeNull();
  });

  it('keeps the request list and statistics on the same window when changing presets', () => {
    renderPage('/tenant/traces?tid=TenantA');
    const checkRange = (hours: number, interval: string) => {
      const { from, to } = hookMocks.useGatewayRequestTraces.mock.calls.at(-1)![0];
      expect(Date.parse(to) - Date.parse(from)).toBe(hours * 3_600_000);
      expect(hookMocks.useGatewayRequestTraceStatistics.mock.calls.at(-1)![0]).toMatchObject({
        from,
        to,
        interval
      });
    };
    checkRange(24, 'hour');
    expect(screen.getByRole('button', { name: '近 24 小时', pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));
    checkRange(7 * 24, 'day');
    expect(screen.getByRole('button', { name: '近 7 天', pressed: true })).toBeTruthy();
  });

  it('preserves historical deep links and request filters when selecting a new time window', () => {
    const from = '2026-05-01T00:00:00.000Z';
    const to = '2026-05-02T00:00:00.000Z';
    renderPage(`/tenant/traces?tid=TenantA&status=failed&from=${from}&to=${to}`);
    expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)![0]).toMatchObject({
      from,
      to,
      status: 'failed'
    });
    expect(screen.getByText('请求列表')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '近 1 小时' }));
    expect(hookMocks.useGatewayRequestTraceStatistics.mock.calls.at(-1)![0]).toMatchObject({
      interval: 'hour',
      status: 'failed'
    });
  });

  it('requests and advances the server page without a separate query action', async () => {
    renderPage();

    expect(hookMocks.useGatewayRequestTraces.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ page: 3, pageSize: 20 })
    );
    expect(screen.getByText('Coding Agent')).toBeTruthy();
    expect(screen.getByText('API')).toBeTruthy();
    expect(screen.getByText('BaseAgent')).toBeTruthy();
    expect(screen.queryByText('API Key')).toBeNull();
    expect(screen.queryByText(/unknown\s*·\s*unknown/i)).toBeNull();
    const queryButtons = Array.from(document.querySelectorAll('button')).filter(
      (button) => button.textContent?.replace(/\s+/g, '') === '查询'
    );
    expect(queryButtons).toHaveLength(0);

    const previousPageButton = document.querySelector('[aria-label="left"]')?.closest('button');
    expect(previousPageButton).toBeTruthy();
    if (!previousPageButton) {
      throw new Error('Previous page button not found');
    }
    fireEvent.click(previousPageButton);
    await waitFor(() => {
      const latestCall = hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0];
      expect(latestCall).toEqual(expect.objectContaining({ page: 2, pageSize: 20 }));
    });
  });

  it('applies the search after typing pauses and selects immediately, then clears them', async () => {
    renderPage('/tenant/traces?tid=TenantA');

    fireEvent.change(screen.getByLabelText('搜索请求'), { target: { value: 'gpt-5' } });
    expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0]?.search).toBeUndefined();
    await waitFor(() =>
      expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ search: 'gpt-5', page: 1 })
      )
    );

    fireEvent.mouseDown(screen.getByRole('combobox', { name: '状态' }));
    fireEvent.click(
      await waitFor(() => {
        const option = document.querySelector<HTMLElement>('.ant-select-item-option[title="失败"]');
        if (!option) throw new Error('status option not rendered');
        return option;
      })
    );
    expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ search: 'gpt-5', status: 'failed' })
    );
    expect(hookMocks.useGatewayRequestTraceStatistics.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ search: 'gpt-5', status: 'failed' })
    );

    fireEvent.click(screen.getAllByRole('button', { name: '清除筛选' })[0]!);
    const cleared = hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0];
    expect(cleared).toEqual(expect.objectContaining({ status: undefined }));
    expect(cleared?.search).toBeUndefined();
    expect(cleared?.from).toBeTruthy();
    expect((screen.getByLabelText('搜索请求') as HTMLInputElement).value).toBe('');
  });

  it('redirects legacy links on the entered prefix and keeps the list filters', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: trace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    render(
      <AntdApp>
        <MemoryRouter
          initialEntries={[
            '/console/gateway-requests?tid=TenantA&status=failed&requestId=20260715123456requesttrace'
          ]}
        >
          <Routes>
            <Route path="/console/gateway-requests" element={<GatewayRequestsRedirect />} />
            <Route path="/console/traces" element={<GatewayRequestTracesPage />} />
            <Route path="/console/traces/detail" element={<TraceDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AntdApp>
    );

    fireEvent.click(screen.getByRole('button', { name: '返回请求列表' }));
    expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('opens a request from its keyboard-reachable time link', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: trace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    renderPage('/tenant/traces?tid=TenantA&status=failed');

    const link = getElement('.gateway-request-open');
    expect(link.getAttribute('href')).toContain('/tenant/traces/detail?');
    expect(link.getAttribute('href')).toContain(`request=${trace.requestId}`);
    fireEvent.click(link);
    fireEvent.click(screen.getByRole('button', { name: '返回请求列表' }));
    expect(hookMocks.useGatewayRequestTraces.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('opens request summaries and restricted context without losing the request when returning', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: trace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayLLMContext.mockReturnValue({
      data: undefined,
      error: { status: 403 },
      isLoading: false,
      refetch: vi.fn()
    });
    renderPage('/tenant/traces/detail?tid=TenantA&request=' + trace.requestId);
    fireEvent.click(screen.getByRole('button', { name: '查看输入输出' }));
    expect(screen.getByText('请求与响应')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看原始上下文' }));
    expect(screen.getByText('无权查看企业模型请求')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回上一级' }));
    expect(screen.getByText('请求与响应')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByText('更多信息')).toBeTruthy();
  });

  it('shows the semantic caller once and keeps access details secondary', () => {
    hookMocks.useGatewayRequestTraces.mockReturnValue({
      data: {
        data: [baseAgentTrace, legacyApiTrace],
        pagination: { current: 1, pageSize: 20, total: 2 }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: baseAgentTrace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();

    expect(screen.getAllByText('BaseAgent').length).toBeGreaterThan(0);
    expect(screen.getByText('API')).toBeTruthy();
    expect(screen.getByText('TL-Agent')).toBeTruthy();
    fireEvent.click(getElement('.gateway-request-open'));
    expect(screen.queryByRole('tab', { name: '智能体上下文' })).toBeNull();
    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '调用方'));
    expect(screen.getByText('接入信息')).toBeTruthy();
  });

  it('surfaces malformed legacy attribution as a data error instead of inventing a caller', () => {
    hookMocks.useGatewayRequestTraces.mockReturnValue({
      data: {
        data: [
          {
            ...trace,
            requestId: '20260715123459malformedtrace',
            clientId: '',
            clientKind: '',
            applicationId: '',
            appKind: '',
            callerType: 'unknown',
            agentId: ''
          }
        ],
        pagination: { current: 1, pageSize: 20, total: 1 }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();

    expect(screen.getByText('归因数据异常')).toBeTruthy();
    expect(screen.queryByText('未知调用方')).toBeNull();
    expect(screen.queryByText('API')).toBeNull();
  });

  it('renders new trace summaries and truthful legacy empty states without raw backend errors', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: {
        ...trace,
        status: 'failed',
        stage: 'provider',
        statusCode: 503,
        errorReason: 'provider_unavailable',
        errorMessage: 'model provider was unavailable',
        responseSnapshot: {
          schemaVersion: 1,
          streamEventCount: 4,
          contentEventCount: 3,
          reasoningEventCount: 1,
          firstChunkLatencyMs: 125,
          firstContentLatencyMs: 180
        },
        requestSnapshot: {},
        routeDecision: {},
        spans: [],
        stageEvents: []
      },
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    expect(screen.getAllByText('0.125 s').length).toBeGreaterThan(0);
    expect(screen.getByText('模型供应商暂时不可用')).toBeTruthy();
    expect(screen.getByText('未记录执行链路')).toBeTruthy();
    const moreInformation = getElement('.gateway-trace-more');
    fireEvent.click(getRoleElement(moreInformation, 'tab', '输入输出'));
    expect(screen.getByText('这条请求没有记录输入摘要。')).toBeTruthy();
    fireEvent.click(getRoleElement(moreInformation, 'tab', '模型与路由'));
    expect(screen.getByText('这条请求没有记录路由决策。')).toBeTruthy();
    expect(screen.queryByText('model provider was unavailable')).toBeNull();
    expect(screen.queryByText('{}')).toBeNull();
  });

  it('renders recorder spans and declared agent context without inventing executed tool spans', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: {
        ...trace,
        modelName: 'GPT-5',
        requestSnapshot: {
          schemaVersion: 1,
          requestedModel: 'gpt-5',
          agentMode: 'agent',
          pluginNames: ['memory'],
          skillNames: ['order-search'],
          toolNames: ['lookup_order']
        },
        responseSnapshot: {
          schemaVersion: 1,
          statusCode: 200,
          finishReason: 'stop',
          hasVisibleContent: true
        },
        stageEvents: [
          { stage: 'provider', status: 'succeeded', latencyMs: 120, at: trace.createdAt }
        ],
        spans: [
          {
            traceId: trace.traceId,
            spanId: 'root-span',
            name: 'gateway.request',
            kind: 'server',
            status: 'succeeded',
            startedAt: trace.createdAt,
            endedAt: trace.completedAt,
            durationMs: 200,
            attributes: {}
          },
          {
            traceId: trace.traceId,
            spanId: 'model-span',
            parentSpanId: 'root-span',
            name: 'model.inference',
            kind: 'llm',
            status: 'succeeded',
            startedAt: trace.createdAt,
            endedAt: trace.completedAt,
            durationMs: 120,
            attributes: {
              modelRequest: { requestedModel: 'gpt-5', toolCount: 1 },
              modelResponse: { statusCode: 200, finishReason: 'stop' }
            }
          }
        ]
      },
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '智能体上下文'));
    expect(screen.getByText('memory')).toBeTruthy();
    expect(screen.getByText('order-search')).toBeTruthy();
    expect(screen.getByText('lookup_order')).toBeTruthy();
    expect(screen.getAllByText('网关请求').length).toBeGreaterThan(0);
    expect(screen.getAllByText('模型推理').length).toBeGreaterThan(0);
    expect(screen.queryByText('gateway.request')).toBeNull();
    expect(screen.queryByText('model.inference')).toBeNull();
  });

  it('renders the bounded tool name for a response-observed tool span', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: {
        ...trace,
        spans: [
          {
            traceId: trace.traceId,
            spanId: 'root-span',
            name: 'gateway.request',
            kind: 'server',
            status: 'succeeded',
            startedAt: trace.createdAt,
            endedAt: trace.completedAt,
            durationMs: 200,
            attributes: {}
          },
          {
            traceId: trace.traceId,
            spanId: 'tool-span',
            parentSpanId: 'root-span',
            name: 'model.tool_call',
            kind: 'tool',
            status: 'succeeded',
            startedAt: trace.createdAt,
            endedAt: trace.completedAt,
            durationMs: 45,
            attributes: {
              toolName: 'search_catalog',
              observationSource: 'model_response',
              argumentsRecorded: false
            }
          }
        ]
      },
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    expect(screen.getAllByText('search_catalog').length).toBeGreaterThan(0);
    expect(screen.queryByText('model.tool_call')).toBeNull();
  });

  it('renders complete provider-boundary request and streaming response bytes on a timeline', async () => {
    const requestBody =
      '{"model":"gpt-5.5","input":"PRIVATE_PROMPT_TAIL_SENTINEL","tools":[{"name":"lookup_order"}],"reasoning":{"effort":"high"}}';
    const responseChunk =
      'event: response.output_item.added\ndata: {"type":"function_call","name":"lookup_order","arguments":"{\\"id\\":7}"}\n\n';
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: trace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayLLMContext.mockReturnValue({
      data: {
        requestId: trace.requestId,
        capture: {
          status: 'complete',
          requestBytes: requestBody.length,
          responseBytes: responseChunk.length,
          responseChunks: 1,
          completedAt: trace.completedAt,
          error: ''
        },
        data: [
          {
            id: 1,
            kind: 'llm_request',
            sequence: 0,
            protocol: 'openai.responses',
            mediaType: 'application/json',
            isStream: false,
            isTerminal: false,
            payloadBase64: window.btoa(requestBody),
            byteLength: requestBody.length,
            sha256: 'a'.repeat(64),
            observedAt: trace.createdAt,
            createdAt: trace.createdAt
          },
          {
            id: 2,
            kind: 'llm_response',
            sequence: 0,
            protocol: 'openai.responses',
            mediaType: 'text/event-stream',
            isStream: true,
            isTerminal: false,
            payloadBase64: window.btoa(responseChunk),
            byteLength: responseChunk.length,
            sha256: 'b'.repeat(64),
            observedAt: trace.updatedAt,
            createdAt: trace.updatedAt
          }
        ],
        pagination: { nextAfterId: 2, hasMore: true }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '原始上下文'));
    expect(screen.getAllByText('llm_request').length).toBeGreaterThan(0);
    expect(screen.getAllByText('llm_response').length).toBeGreaterThan(0);
    const context = document.querySelector('.gateway-llm-context');
    expect(context?.textContent).toContain('PRIVATE_PROMPT_TAIL_SENTINEL');
    expect(context?.textContent).toContain('lookup_order');
    expect(context?.textContent).toMatch(/"effort"\s*:\s*"high"/);
    expect(context?.textContent).toMatch(/"arguments"\s*:\s*"\{\\"id\\":7}"/);
    expect(context?.textContent).not.toContain('[truncated]');
    expect(context?.textContent).toContain('OpenAI Responses');
    expect(context?.textContent).not.toContain('openai.responses');
    // The archive records when the capture completed; the summary must show it,
    // not only the status and byte counts.
    expect(
      document.querySelector(`.gateway-llm-context time[datetime="${trace.completedAt}"]`)
    ).not.toBeNull();
    const contextButtons = getElement('.gateway-llm-context').querySelectorAll('button');
    expect(
      Array.from(contextButtons).filter(
        (button) => button.textContent?.replace(/\s+/g, '') === '下载原始字节'
      )
    ).toHaveLength(2);

    fireEvent.click(getRoleElement(getElement('.gateway-llm-context'), 'button', '加载更多上下文'));
    await waitFor(() => {
      expect(hookMocks.useGatewayLLMContext.mock.calls.at(-1)?.[1]).toEqual({
        afterId: 2,
        limit: 100
      });
    });
  });

  it('truthfully marks a failed side-path capture as incomplete without hiding stored bytes', () => {
    const partialBody = '{"partial":"still-queryable"}';
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: trace,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayLLMContext.mockReturnValue({
      data: {
        requestId: trace.requestId,
        capture: {
          status: 'failed',
          requestBytes: partialBody.length,
          responseBytes: 0,
          responseChunks: 0,
          error: 'trace payload queue full'
        },
        data: [
          {
            id: 3,
            kind: 'llm_request',
            sequence: 0,
            protocol: 'openai.responses',
            mediaType: 'application/json',
            isStream: false,
            isTerminal: false,
            payloadBase64: window.btoa(partialBody),
            byteLength: partialBody.length,
            sha256: 'c'.repeat(64),
            observedAt: trace.createdAt,
            createdAt: trace.createdAt
          }
        ],
        pagination: { nextAfterId: 3, hasMore: false }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '原始上下文'));
    expect(screen.getByText('Trace 采集不完整')).toBeTruthy();
    expect(screen.getByText(/trace payload queue full/)).toBeTruthy();
    expect(document.querySelector('.gateway-llm-context')?.textContent).toContain(
      'still-queryable'
    );
  });

  it('says when cost and raw model context were not recorded instead of showing zeros', () => {
    hookMocks.useGatewayRequestTrace.mockReturnValue({
      data: { ...trace, costCents: 0 },
      error: null,
      isLoading: false,
      refetch: vi.fn()
    });
    hookMocks.useGatewayLLMContext.mockReturnValue({
      data: {
        requestId: trace.requestId,
        capture: {
          status: 'unavailable',
          requestBytes: 0,
          responseBytes: 0,
          responseChunks: 0,
          error: ''
        },
        data: [],
        pagination: { nextAfterId: 0, hasMore: false }
      },
      error: null,
      isFetching: false,
      isLoading: false,
      refetch: vi.fn()
    });

    renderPage();
    fireEvent.click(getElement('.gateway-request-open'));

    expect(screen.getByText('网关没有记录这条请求的计费金额')).toBeTruthy();
    expect(screen.queryByText('￥0.00')).toBeNull();
    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '原始上下文'));
    expect(screen.getByText('没有原始模型上下文')).toBeTruthy();
  });
});
