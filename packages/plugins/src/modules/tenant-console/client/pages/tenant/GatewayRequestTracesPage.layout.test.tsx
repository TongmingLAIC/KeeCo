import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import type { ComponentType, ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import GatewayRequestTracesPage from './GatewayRequestTracesPage';
import SpanDetailPage from './SpanDetailPage';
import TraceDetailPage from './TraceDetailPage';

const { detailTrace, refetch, statisticsRef, traces, viewport } = vi.hoisted(() => ({
  detailTrace: {
    data: undefined as Record<string, unknown> | undefined,
    isLoading: false,
    error: null as Error | null,
    refetch: vi.fn()
  },
  refetch: vi.fn(),
  statisticsRef: {
    data: undefined as Record<string, unknown> | undefined
  },
  traces: [] as Array<Record<string, unknown>>,
  viewport: { width: 1440 }
}));

vi.mock('@keeco/shared/hooks', () => ({
  useGatewayLLMContext: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useGatewayRequestTraces: () => ({
    data: { data: traces },
    isLoading: false,
    isFetching: false,
    error: null,
    refetch
  }),
  useGatewayRequestTraceStatistics: () => ({
    data: statisticsRef.data,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useGatewayRequestTrace: () => detailTrace
}));

type MockEdgeProps = {
  id: string;
  data?: unknown;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: string;
  targetPosition: string;
};

vi.mock('@xyflow/react', () => {
  return {
    ReactFlowProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    ReactFlow: ({
      children,
      edges = [],
      edgeTypes = {}
    }: {
      children?: ReactNode;
      edges?: Array<{ id: string; type?: string; data?: unknown }>;
      edgeTypes?: Record<string, ComponentType<MockEdgeProps>>;
    }) => (
      <div data-testid="react-flow">
        {edges.map((edge) => {
          const EdgeComponent = edge.type ? edgeTypes[edge.type] : undefined;
          if (!EdgeComponent) return null;
          return (
            <EdgeComponent
              key={edge.id}
              id={edge.id}
              data={edge.data}
              sourceX={0}
              sourceY={0}
              targetX={100}
              targetY={0}
              sourcePosition="right"
              targetPosition="left"
            />
          );
        })}
        {children}
      </div>
    ),
    Background: () => null,
    Handle: () => null,
    BaseEdge: ({ className }: { className?: string }) => (
      <div className={className} data-testid="base-edge" />
    ),
    EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
    Position: { Left: 'left', Right: 'right' },
    getSmoothStepPath: () => ['M0 0', 0, 0],
    useNodesState: (initial: unknown) => [initial, vi.fn(), vi.fn()],
    useEdgesState: (initial: unknown) => [initial, vi.fn(), vi.fn()],
    useReactFlow: () => ({ fitView: vi.fn() })
  };
});

function renderTraceStudio(initialEntry: string) {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/:console/traces" element={<GatewayRequestTracesPage />} />
          <Route path="/:console/traces/span" element={<SpanDetailPage />} />
          <Route path="/:console/traces/detail" element={<TraceDetailPage />} />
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

describe('GatewayRequestTracesPage layout', () => {
  beforeEach(() => {
    traces.length = 0;
    statisticsRef.data = undefined;
    detailTrace.data = undefined;
    detailTrace.isLoading = false;
    detailTrace.error = null;
    detailTrace.refetch.mockReset();
    refetch.mockReset();
    viewport.width = 1440;
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: String(query).includes('min-width'),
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
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      get: () => viewport.width
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses a concise DataProTable workspace on the traces list route', () => {
    renderTraceStudio('/tenant/traces?tid=Tenant123456');

    expect(document.querySelector('.gateway-request-page')).toBeTruthy();
    expect(document.querySelector('.data-pro-table')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '模型请求' })).toBeTruthy();
    expect(screen.getByText('最近请求')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '刷新' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '查询' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: '时间' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '调用方' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Token' })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: '隐式缓存命中' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '输入 Token' })).toBeNull();
    expect(screen.queryByText('本页请求')).toBeNull();
    expect(screen.queryByText('请求详情')).toBeNull();
  }, 30_000);

  it('opens the enterprise request summary with access to failures and detailed filters', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      callerType: 'tl_agent',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 429,
      latencyMs: 500,
      totalTokens: 1490,
      createdAt: '2026-07-17T12:00:00Z'
    });
    render(
      <AntdApp>
        <ManagementScopeContext.Provider value={{ tenantId: 'Tenant123456' }}>
          <MemoryRouter initialEntries={['/tenant/traces?tid=Tenant123456']}>
            <GatewayRequestTracesPage />
          </MemoryRouter>
        </ManagementScopeContext.Provider>
      </AntdApp>
    );
    const list = getElement('.gateway-request-list');
    expect(Array.from(list.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual([
      '模型',
      '用户',
      '调用方',
      'Token',
      '状态'
    ]);
    expect(getElement('button[aria-label="查看失败详情 429"]').textContent).toBe('失败');
    fireEvent.click(getRoleElement(list, 'button', '筛选与明细'));
    expect(list.querySelector('thead')?.textContent).toContain('时间');
    expect(screen.getByText('失败 429')).toBeTruthy();
  });

  it('opens the enterprise request summary with access to failures and detailed filters', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      callerType: 'tl_agent',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 429,
      latencyMs: 500,
      totalTokens: 1490,
      createdAt: '2026-07-17T12:00:00Z'
    });
    render(
      <AntdApp>
        <ManagementScopeContext.Provider value={{ tenantId: 'Tenant123456' }}>
          <MemoryRouter initialEntries={['/tenant/traces?tid=Tenant123456']}>
            <GatewayRequestTracesPage />
          </MemoryRouter>
        </ManagementScopeContext.Provider>
      </AntdApp>
    );
    const list = getElement('.gateway-request-list');
    expect(Array.from(list.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual([
      '模型',
      '用户',
      '调用方',
      'Token',
      '状态'
    ]);
    expect(getElement('button[aria-label="查看失败详情 429"]').textContent).toBe('失败');
    fireEvent.click(getRoleElement(list, 'button', '筛选与明细'));
    expect(list.querySelector('thead')?.textContent).toContain('时间');
    expect(screen.getByText('失败 429')).toBeTruthy();
  });

  it('names the failed terminal stage of a request chain in Chinese', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 503,
      latencyMs: 500,
      createdAt: '2026-07-17T12:00:00Z'
    });
    detailTrace.data = {
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      provider: 'sophnet',
      status: 'failed',
      statusCode: 503,
      errorReason: 'provider_unavailable',
      createdAt: '2026-07-17T12:00:00Z',
      requestSnapshot: {},
      responseSnapshot: {},
      routeDecision: {},
      spans: [],
      stageEvents: [
        { stage: 'request_received', status: 'ok', latencyMs: 0, at: '2026-07-17T12:00:00Z' },
        { stage: 'provider', status: 'error', latencyMs: 120, at: '2026-07-17T12:00:00.1Z' },
        { stage: 'failed', status: 'error', latencyMs: 0, at: '2026-07-17T12:00:00.2Z' }
      ]
    };
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    fireEvent.click(getElement('button[aria-label="查看失败详情 503"]'));

    const chain = getElement('.gateway-failure-steps');
    expect(chain.textContent).toContain('请求失败');
    expect(chain.textContent).not.toContain('failed');
  });

  it('does not present a truncated reply as a plain success', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'truncated',
      statusCode: 200,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const status = getElement('.gateway-request-status');
    expect(status.textContent).toContain('输出被截断');
    expect(status.textContent).not.toContain('成功');
  });

  it.each([
    ['refused', '请求被拒绝'],
    ['cancelled', '已取消']
  ])('labels the %s status in Chinese instead of its raw code', (status, label) => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status,
      statusCode: 0,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const cell = getElement('.gateway-request-status');
    expect(cell.textContent).toContain(label);
    expect(cell.textContent).not.toContain(status);
  });

  it('opens the enterprise request summary with access to failures and detailed filters', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      callerType: 'tl_agent',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 429,
      latencyMs: 500,
      totalTokens: 1490,
      createdAt: '2026-07-17T12:00:00Z'
    });
    render(
      <AntdApp>
        <ManagementScopeContext.Provider value={{ tenantId: 'Tenant123456' }}>
          <MemoryRouter initialEntries={['/tenant/traces?tid=Tenant123456']}>
            <GatewayRequestTracesPage />
          </MemoryRouter>
        </ManagementScopeContext.Provider>
      </AntdApp>
    );
    const list = getElement('.gateway-request-list');
    expect(Array.from(list.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual([
      '模型',
      '用户',
      '调用方',
      'Token',
      '状态'
    ]);
    expect(getElement('button[aria-label="查看失败详情 429"]').textContent).toBe('失败');
    fireEvent.click(getRoleElement(list, 'button', '筛选与明细'));
    expect(list.querySelector('thead')?.textContent).toContain('时间');
    expect(screen.getByText('失败 429')).toBeTruthy();
  });

  it('names the failed terminal stage of a request chain in Chinese', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 503,
      latencyMs: 500,
      createdAt: '2026-07-17T12:00:00Z'
    });
    detailTrace.data = {
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      provider: 'sophnet',
      status: 'failed',
      statusCode: 503,
      errorReason: 'provider_unavailable',
      createdAt: '2026-07-17T12:00:00Z',
      requestSnapshot: {},
      responseSnapshot: {},
      routeDecision: {},
      spans: [],
      stageEvents: [
        { stage: 'request_received', status: 'ok', latencyMs: 0, at: '2026-07-17T12:00:00Z' },
        { stage: 'provider', status: 'error', latencyMs: 120, at: '2026-07-17T12:00:00.1Z' },
        { stage: 'failed', status: 'error', latencyMs: 0, at: '2026-07-17T12:00:00.2Z' }
      ]
    };
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    fireEvent.click(getElement('button[aria-label="查看失败详情 503"]'));

    const chain = getElement('.gateway-failure-steps');
    expect(chain.textContent).toContain('请求失败');
    expect(chain.textContent).not.toContain('failed');
  });

  it('does not present a truncated reply as a plain success', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'truncated',
      statusCode: 200,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const status = getElement('.gateway-request-status');
    expect(status.textContent).toContain('输出被截断');
    expect(status.textContent).not.toContain('成功');
  });

  it.each([
    ['refused', '请求被拒绝'],
    ['cancelled', '已取消']
  ])('labels the %s status in Chinese instead of its raw code', (status, label) => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status,
      statusCode: 0,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const cell = getElement('.gateway-request-status');
    expect(cell.textContent).toContain(label);
    expect(cell.textContent).not.toContain(status);
  });

  it('opens the enterprise request summary with access to failures and detailed filters', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      callerType: 'tl_agent',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 429,
      latencyMs: 500,
      totalTokens: 1490,
      createdAt: '2026-07-17T12:00:00Z'
    });
    render(
      <AntdApp>
        <ManagementScopeContext.Provider value={{ tenantId: 'Tenant123456' }}>
          <MemoryRouter initialEntries={['/tenant/traces?tid=Tenant123456']}>
            <GatewayRequestTracesPage />
          </MemoryRouter>
        </ManagementScopeContext.Provider>
      </AntdApp>
    );
    const list = getElement('.gateway-request-list');
    expect(Array.from(list.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual([
      '模型',
      '用户',
      '调用方',
      'Token',
      '状态'
    ]);
    expect(getElement('button[aria-label="查看失败详情 429"]').textContent).toBe('失败');
    fireEvent.click(getRoleElement(list, 'button', '筛选与明细'));
    expect(list.querySelector('thead')?.textContent).toContain('时间');
    expect(screen.getByText('失败 429')).toBeTruthy();
  });

  it('opens the enterprise request summary with access to failures and detailed filters', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      callerType: 'tl_agent',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 429,
      latencyMs: 500,
      totalTokens: 1490,
      createdAt: '2026-07-17T12:00:00Z'
    });
    render(
      <AntdApp>
        <ManagementScopeContext.Provider value={{ tenantId: 'Tenant123456' }}>
          <MemoryRouter initialEntries={['/tenant/traces?tid=Tenant123456']}>
            <GatewayRequestTracesPage />
          </MemoryRouter>
        </ManagementScopeContext.Provider>
      </AntdApp>
    );
    const list = getElement('.gateway-request-list');
    expect(Array.from(list.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual([
      '模型',
      '用户',
      '调用方',
      'Token',
      '状态'
    ]);
    expect(getElement('button[aria-label="查看失败详情 429"]').textContent).toBe('失败');
    fireEvent.click(getRoleElement(list, 'button', '筛选与明细'));
    expect(list.querySelector('thead')?.textContent).toContain('时间');
    expect(screen.getByText('失败 429')).toBeTruthy();
  });

  it('names the failed terminal stage of a request chain in Chinese', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'failed',
      statusCode: 503,
      latencyMs: 500,
      createdAt: '2026-07-17T12:00:00Z'
    });
    detailTrace.data = {
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      provider: 'sophnet',
      status: 'failed',
      statusCode: 503,
      errorReason: 'provider_unavailable',
      createdAt: '2026-07-17T12:00:00Z',
      requestSnapshot: {},
      responseSnapshot: {},
      routeDecision: {},
      spans: [],
      stageEvents: [
        { stage: 'request_received', status: 'ok', latencyMs: 0, at: '2026-07-17T12:00:00Z' },
        { stage: 'provider', status: 'error', latencyMs: 120, at: '2026-07-17T12:00:00.1Z' },
        { stage: 'failed', status: 'error', latencyMs: 0, at: '2026-07-17T12:00:00.2Z' }
      ]
    };
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    fireEvent.click(getElement('button[aria-label="查看失败详情 503"]'));

    const chain = getElement('.gateway-failure-steps');
    expect(chain.textContent).toContain('请求失败');
    expect(chain.textContent).not.toContain('failed');
  });

  it('does not present a truncated reply as a plain success', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status: 'truncated',
      statusCode: 200,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const status = getElement('.gateway-request-status');
    expect(status.textContent).toContain('输出被截断');
    expect(status.textContent).not.toContain('成功');
  });

  it.each([
    ['refused', '请求被拒绝'],
    ['cancelled', '已取消']
  ])('labels the %s status in Chinese instead of its raw code', (status, label) => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      platformModel: 'model-demo',
      status,
      statusCode: 0,
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z'
    });
    renderTraceStudio('/tenant/traces?tid=Tenant123456');
    const cell = getElement('.gateway-request-status');
    expect(cell.textContent).toContain(label);
    expect(cell.textContent).not.toContain(status);
  });

  it('renders compact cells with whole-number tokens and a link into the request', () => {
    traces.push({
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      userEmail: 'zhangsan@example.com',
      callerType: 'tl_agent',
      agentId: 'coding-api',
      clientApp: 'tl-agent',
      clientDetection: 'header',
      operation: 'chat.completions',
      platformModel: 'sophnet/gpt-5.5',
      provider: 'sophnet',
      streaming: false,
      status: 'failed',
      stage: 'completed',
      statusCode: 500,
      promptTokens: 1200,
      completionTokens: 340,
      totalTokens: 1540,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreate5mTokens: 0,
      explicitCacheCreate1hTokens: 0,
      costCents: 12,
      costCurrency: 'CNY',
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:00Z',
      routeDecision: {
        gatewayRevision: '89c09c12d3f8',
        gatewayInstance: 'gateway-a'
      }
    });

    renderTraceStudio('/tenant/traces?tid=Tenant123456');

    expect(screen.getByText('TL-Agent')).toBeTruthy();
    expect(screen.getByText('coding-api')).toBeTruthy();
    expect(screen.getByText('张三')).toBeTruthy();
    expect(screen.getByText('sophnet/gpt-5.5')).toBeTruthy();
    expect(screen.getByText('sophnet')).toBeTruthy();
    expect(screen.getByText('1,540')).toBeTruthy();
    expect(screen.getByText('失败 500')).toBeTruthy();
    expect(document.querySelector('.gateway-request-open')?.getAttribute('href')).toContain(
      'request=20260717120000abcdef123456'
    );
    expect(document.querySelector('.ant-typography-copy')).toBeNull();
  });

  it('navigates to trace detail route with DataProDetail sections', () => {
    const detail = {
      requestId: '20260717120000abcdef123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      userEmail: 'zhangsan@example.com',
      callerType: 'tl_agent',
      agentId: 'coding-api',
      clientApp: 'tl-agent',
      clientDetection: 'header',
      operation: 'chat.completions',
      platformModel: 'sophnet/gpt-5.5',
      provider: 'sophnet',
      streaming: true,
      status: 'succeeded',
      stage: 'completed',
      statusCode: 200,
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreate5mTokens: 0,
      explicitCacheCreate1hTokens: 0,
      costCents: 1,
      costCurrency: 'CNY',
      latencyMs: 80,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:00Z',
      spans: [
        {
          spanId: 'span-root',
          name: 'gateway.request',
          kind: 'agent_request',
          status: 'ok',
          startedAt: '2026-07-17T12:00:00Z',
          endedAt: '2026-07-17T12:00:01Z',
          durationMs: 1000
        },
        {
          spanId: 'span-llm',
          parentSpanId: 'span-root',
          name: 'llm.chat',
          kind: 'llm',
          status: 'ok',
          startedAt: '2026-07-17T12:00:00.100Z',
          endedAt: '2026-07-17T12:00:00.900Z',
          durationMs: 800,
          totalTokens: 30
        }
      ]
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio('/console/traces?tid=Tenant123456&model=channel-model');

    fireEvent.click(getElement('.gateway-request-open'));

    expect(screen.getByRole('button', { name: '返回请求列表' })).toBeTruthy();
    expect(document.querySelector('.data-pro-detail-stack')).toBeTruthy();
    expect(screen.getByRole('region', { name: '执行链路' })).toBeTruthy();
    const tree = screen.getByRole('tree', { name: '执行链路步骤' });
    const rows = () => Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows().map((row) => row.getAttribute('aria-level'))).toEqual(['1', '2']);
    expect(rows()[0]?.textContent).toContain('gateway.request');
    expect(rows()[0]?.textContent).toContain('1 s');
    expect(rows()[1]?.textContent).toContain('llm.chat');
    expect(rows()[1]?.textContent).toContain('800 ms');
    expect(rows()[0]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(rows()[0]!, { key: 'ArrowDown' });
    expect(rows()[1]?.getAttribute('aria-selected')).toBe('true');
    const inspector = screen.getByRole('complementary', { name: '所选步骤' });
    expect(inspector.textContent).toContain('llm.chat');

    const chain = getElement('.gateway-trace-chain');
    fireEvent.click(getRoleElement(chain, 'button', '全部折叠'));
    expect(rows()).toHaveLength(1);
    fireEvent.click(getRoleElement(chain, 'button', '全部展开'));
    expect(rows()).toHaveLength(2);

    expect(screen.getByText('更多信息')).toBeTruthy();
    const moreInformation = getElement('.gateway-trace-more');
    expect(getRoleElement(moreInformation, 'tab', '输入输出')).toBeTruthy();
    expect(getRoleElement(moreInformation, 'tab', '原始上下文')).toBeTruthy();
    expect(getRoleElement(moreInformation, 'tab', '调用方')).toBeTruthy();

    const spanDetail = getElement('.gateway-waterfall-inspector');
    fireEvent.click(getRoleElement(spanDetail, 'button', '独立页打开'));
    expect(screen.getByRole('region', { name: '调用关系' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '步骤指标' })).toBeTruthy();
    // The request-level time grid and the span facts both pair the start with
    // the end time; the 调用关系 grid must not drop the span's end time.
    const relation = screen.getByRole('region', { name: '调用关系' });
    const endedTerm = [...relation.querySelectorAll('dt')].find(
      (node) => node.textContent === '完成时间'
    );
    expect(endedTerm).toBeTruthy();
    // The selected llm.chat span ends at 2026-07-17T12:00:00.900Z; the grid must
    // render that end time (local time zone) rather than leaving only the start.
    expect(endedTerm!.nextElementSibling?.textContent).toContain('2026/7/17');

    fireEvent.click(screen.getByRole('button', { name: '返回请求详情' }));
    expect(screen.getByRole('region', { name: '执行链路' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回请求列表' }));
    expect(screen.getByText('最近请求')).toBeTruthy();
    expect((screen.getByLabelText('模型标识') as HTMLInputElement).value).toBe('channel-model');
  });

  it('exposes the complete request record through task-oriented tabs and raw JSON', () => {
    const completeSpan = {
      traceId: 'trace-complete-123456',
      spanId: 'span-complete-llm',
      parentSpanId: 'span-upstream-parent',
      name: 'llm.complete',
      kind: 'llm',
      status: 'failed',
      message: '模型调用失败',
      startedAt: '2026-07-17T12:00:00.100Z',
      endedAt: '2026-07-17T12:00:01.100Z',
      durationMs: 1000,
      attributes: { retryCount: 1, modelRequest: { temperature: 0.7 } },
      errorReason: 'provider_error',
      errorMessage: '上游返回错误',
      promptTokens: 1200,
      completionTokens: 0,
      totalTokens: 1200,
      cachedTokens: 600,
      costCents: 64,
      costCurrency: 'CNY'
    };
    const detail = {
      requestId: '20260717120000complete123456',
      traceId: 'trace-complete-123456',
      tenantId: 'TenantFull001',
      userId: 'user-complete-1',
      userDisplayName: '完整记录用户',
      userEmail: 'complete@example.com',
      teamId: 'team-observability',
      instanceId: 'instance-gateway-a',
      modelCatalogId: 'catalog-gpt-5-5',
      providerId: 'provider-sophnet',
      clientId: 'client-production-key',
      clientKind: 'api_key',
      clientLabel: '生产调用密钥',
      clientApp: 'tl-agent',
      clientVersion: 'client-version-2.4.1',
      clientDetection: 'header',
      applicationId: 'application-coding',
      appKind: 'agent',
      callerType: 'tl_agent',
      agentId: 'coding-api',
      agentName: 'Coding Agent',
      callerName: 'TL-Agent Runtime',
      callerRuntime: 'node-22',
      operation: 'chat.completions',
      streaming: true,
      provider: 'sophnet',
      modelId: 'model-gpt-5-5',
      modelName: 'GPT-5.5',
      platformModel: 'sophnet/gpt-5.5',
      upstreamModel: 'gpt-5.5-2026-07-01',
      routeDecision: {
        gatewayRevision: 'revision-complete',
        gatewayInstance: 'gateway-a',
        strategy: 'weighted'
      },
      status: 'succeeded',
      stage: 'completed',
      statusCode: 200,
      requestSnapshot: { messageCount: 4, toolCount: 2 },
      responseSnapshot: { finishReason: 'stop', statusCode: 200 },
      stageEvents: [],
      spans: [completeSpan],
      promptTokens: 1200,
      completionTokens: 340,
      totalTokens: 1540,
      cachedTokens: 600,
      implicitCacheHitTokens: 500,
      explicitCacheReadTokens: 100,
      explicitCacheCreate5mTokens: 20,
      explicitCacheCreate1hTokens: 10,
      costCents: 128,
      costCurrency: 'CNY',
      latencyMs: 1420,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:01Z',
      completedAt: '2026-07-17T12:00:01.420Z'
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio(
      '/tenant/traces/detail?tid=Tenant123456&request=20260717120000complete123456'
    );

    expect(screen.getByRole('button', { name: '返回请求列表' })).toBeTruthy();
    expect(screen.getByText('更多信息')).toBeTruthy();
    const spanDetail = getElement('.gateway-waterfall-inspector');
    fireEvent.click(screen.getByText('查看 JSON'));
    const rawSpan = spanDetail.querySelector('.gateway-json-preview');
    expect(rawSpan).toBeTruthy();
    for (const key of Object.keys(completeSpan)) {
      expect(rawSpan?.textContent).toContain(`"${key}"`);
    }

    const moreInformation = getElement('.gateway-trace-more');
    const activePanel = () =>
      getElement('.gateway-trace-more [role="tabpanel"]:not([aria-hidden="true"])');
    fireEvent.click(getRoleElement(moreInformation, 'tab', '标识与状态'));
    expect(screen.getByText('TenantFull001')).toBeTruthy();
    expect(screen.getByText('team-observability')).toBeTruthy();
    expect(screen.getByText('instance-gateway-a')).toBeTruthy();

    fireEvent.click(getRoleElement(moreInformation, 'tab', '调用方'));
    expect(screen.getByText('client-version-2.4.1')).toBeTruthy();
    expect(screen.getByText('application-coding')).toBeTruthy();
    expect(screen.getByText('node-22')).toBeTruthy();

    fireEvent.click(getRoleElement(moreInformation, 'tab', '模型与路由'));
    expect(screen.getByText('catalog-gpt-5-5')).toBeTruthy();
    expect(screen.getByText('provider-sophnet')).toBeTruthy();
    expect(activePanel().textContent).toContain('gpt-5.5-2026-07-01');
    expect(document.querySelector('.gateway-trace-route-decision')).toBeTruthy();
    fireEvent.click(screen.getByText('原始路由决策'));
    expect(
      document.querySelector('.gateway-trace-route-decision .gateway-json-preview')
    ).toBeTruthy();

    fireEvent.click(getRoleElement(moreInformation, 'tab', '用量与时间'));
    expect(activePanel().textContent).toContain('1,540');
    expect(activePanel().textContent).not.toContain('1,540.00');
    expect(activePanel().textContent).toContain('1.42 s');
    expect(activePanel().textContent).toContain('显式缓存创建（5 分钟）');
    expect(activePanel().textContent).toContain('显式缓存创建（1 小时）');

    fireEvent.click(getRoleElement(moreInformation, 'tab', '完整记录'));
    const rawRecord = activePanel().querySelector('.gateway-json-preview');
    expect(rawRecord).toBeTruthy();
    for (const key of Object.keys(detail)) {
      expect(rawRecord?.textContent).toContain(`"${key}"`);
    }
  });

  it('colors the highlighted route by actual channel call outcome', () => {
    const detail = {
      requestId: '20260717120000providerfail123',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      userDisplayName: '张三',
      provider: 'SophNet',
      providerId: 'Ru3Z9k5dc7jU',
      modelCatalogId: '4D5MYLCaPgy',
      modelId: 'sophnet/MiniMax-M3',
      modelName: 'sophnet/MiniMax-M3',
      platformModel: 'sophnet/MiniMax-M3',
      upstreamModel: 'MiniMax-M3',
      clientApp: 'codex',
      clientDetection: 'header',
      operation: 'responses',
      streaming: true,
      status: 'failed',
      stage: 'completed',
      statusCode: 502,
      errorReason: 'provider_error',
      errorMessage: 'upstream provider failed',
      routeDecision: {
        ingressProtocol: 'openai.responses',
        upstreamProtocol: 'openai.chat',
        strategy: 'pass',
        protocolMode: 'translated',
        routingAttempts: [
          {
            order: 1,
            phase: 'edge',
            ingressProtocol: 'openai.responses',
            upstreamProtocol: 'openai.chat',
            strategy: 'pass',
            outcome: 'selected',
            reason: 'selected'
          },
          {
            order: 2,
            phase: 'channel',
            ingressProtocol: 'openai.responses',
            upstreamProtocol: 'openai.chat',
            strategy: 'pass',
            outcome: 'failed',
            reason: 'provider_error',
            channel: 'SophNet'
          }
        ]
      },
      promptTokens: 10,
      completionTokens: 0,
      totalTokens: 10,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreate5mTokens: 0,
      explicitCacheCreate1hTokens: 0,
      costCents: 0,
      costCurrency: 'CNY',
      latencyMs: 120,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:01Z',
      completedAt: '2026-07-17T12:00:01Z'
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio(
      '/tenant/traces/detail?tid=Tenant123456&request=20260717120000providerfail123'
    );
    fireEvent.click(getRoleElement(getElement('.gateway-trace-more'), 'tab', '模型与路由'));

    const routePanel = document.querySelector('.gateway-trace-route-decision');
    expect(routePanel?.textContent).toContain('路由边 · 已选中');
    expect(routePanel?.textContent).toContain('通道 · 失败');
    expect(routePanel?.textContent).toContain('模型供应商返回错误');
    expect(routePanel?.textContent).toContain('OpenAI Responses');
    expect(routePanel?.textContent).toContain('OpenAI Chat');
    expect(routePanel?.textContent).not.toContain('openai.');
    expect(routePanel?.textContent).not.toContain('provider_error');
    expect(document.querySelector('.protocol-route-flow__edge-path--verify-failed')).toBeTruthy();
    expect(document.querySelector('.protocol-route-flow__deny')).toBeTruthy();
  });

  it('names gateway stage events in the stage timeline instead of showing raw stage codes', () => {
    const detail = {
      requestId: '20260717120000stages123456',
      tenantId: 'Tenant123456',
      platformModel: 'sophnet/gpt-5.5',
      status: 'succeeded',
      stage: 'completed',
      statusCode: 200,
      latencyMs: 80,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:00Z',
      spans: [],
      stageEvents: [
        { stage: 'request_received', status: 'ok', latencyMs: 0, at: '2026-07-17T12:00:00Z' },
        { stage: 'provider', status: 'ok', latencyMs: 72, at: '2026-07-17T12:00:00.008Z' },
        { stage: 'completed', status: 'ok', latencyMs: 0, at: '2026-07-17T12:00:00.08Z' }
      ]
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio('/tenant/traces/detail?tid=Tenant123456&request=20260717120000stages123456');

    const timeline = screen.getByLabelText('请求阶段时间线');
    expect(timeline.textContent).toContain('网关接收');
    expect(timeline.textContent).toContain('供应商响应');
    expect(timeline.textContent).toContain('请求结束');
    expect(timeline.textContent).not.toMatch(/request_received|completed/);
  });

  it('uses an Ant Timeline when only legacy stage events are available', () => {
    const detail = {
      requestId: '20260717120000legacy123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      clientApp: 'tl-agent',
      clientDetection: 'header',
      operation: 'chat.completions',
      platformModel: 'sophnet/gpt-5.5',
      streaming: false,
      status: 'succeeded',
      stage: 'completed',
      statusCode: 200,
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreate5mTokens: 0,
      explicitCacheCreate1hTokens: 0,
      costCents: 1,
      costCurrency: 'CNY',
      latencyMs: 80,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:00Z',
      stageEvents: [
        {
          stage: 'authentication',
          status: 'succeeded',
          latencyMs: 8,
          at: '2026-07-17T12:00:00Z'
        },
        {
          stage: 'model_inference',
          status: 'succeeded',
          latencyMs: 72,
          at: '2026-07-17T12:00:00.008Z'
        }
      ]
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio('/tenant/traces/detail?tid=Tenant123456&request=20260717120000legacy123456');

    const timeline = screen.getByLabelText('请求阶段时间线');
    expect(timeline.querySelector('.ant-timeline')).toBeTruthy();
    expect(screen.getByText('身份认证')).toBeTruthy();
    expect(screen.getByText('模型推理')).toBeTruthy();
    expect(screen.queryByText(/authentication|model_inference/)).toBeNull();
    expect(screen.queryByRole('tree', { name: '执行链路步骤' })).toBeNull();
  });

  it('uses an error Alert for failed request diagnostics', () => {
    const detail = {
      requestId: '20260717120000failed123456',
      tenantId: 'Tenant123456',
      userId: 'user-1',
      clientApp: 'tl-agent',
      clientDetection: 'header',
      operation: 'chat.completions',
      platformModel: 'sophnet/gpt-5.5',
      streaming: false,
      status: 'failed',
      stage: 'completed',
      statusCode: 504,
      errorReason: 'upstream_timeout',
      errorMessage: '上游模型在超时时间内未响应',
      promptTokens: 10,
      completionTokens: 0,
      totalTokens: 10,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreate5mTokens: 0,
      explicitCacheCreate1hTokens: 0,
      costCents: 0,
      costCurrency: 'CNY',
      latencyMs: 30_000,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:30Z'
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio('/tenant/traces/detail?tid=Tenant123456&request=20260717120000failed123456');

    const alert = document.querySelector('.gateway-trace-error.ant-alert-error');
    expect(alert).toBeTruthy();
    expect(alert?.textContent).toContain('上游响应超时');
    expect(alert?.textContent).toContain('上游模型在超时时间内未响应');
    expect(alert?.textContent).not.toContain('upstream_timeout');
  });

  it('names trace failure reasons and identity codes in Chinese without leaking raw codes', () => {
    const detail = {
      requestId: '20260717120000rawcodes123456',
      tenantId: 'Tenant123456',
      clientKind: 'api_key',
      clientDetection: 'header',
      appKind: 'agent',
      callerType: 'api_agent',
      operation: 'chat.completions',
      platformModel: 'sophnet/gpt-5.5',
      streaming: false,
      status: 'failed',
      stage: 'provider',
      statusCode: 502,
      errorReason: 'model_input_count_failed',
      errorMessage: 'model provider request failed',
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:01Z',
      requestSnapshot: {},
      responseSnapshot: {},
      routeDecision: {},
      spans: [
        {
          traceId: 'trace-raw',
          spanId: 'span-raw',
          name: 'provider',
          kind: 'internal',
          status: 'error',
          startedAt: '2026-07-17T12:00:00Z',
          endedAt: '2026-07-17T12:00:01Z',
          durationMs: 1000,
          errorReason: 'provider_timeout',
          errorMessage: 'model provider timed out after 1000ms'
        }
      ],
      stageEvents: []
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio(
      '/tenant/traces/detail?tid=Tenant123456&request=20260717120000rawcodes123456'
    );

    const alert = document.querySelector('.gateway-trace-error.ant-alert-error');
    expect(alert?.textContent).toContain('输入 Token 计数失败');
    expect(alert?.textContent).not.toContain('model_input_count_failed');
    expect(alert?.textContent).not.toContain('model provider request failed');
    const inspector = getElement('.gateway-waterfall-inspector');
    expect(inspector.textContent).toContain('模型服务响应超时');
    expect(inspector.textContent).not.toContain('provider_timeout');
    expect(inspector.textContent).not.toContain('model provider timed out after 1000ms');

    const moreInformation = getElement('.gateway-trace-more');
    fireEvent.click(getRoleElement(moreInformation, 'tab', '标识与状态'));
    const identity = getElement('.gateway-trace-more [role="tabpanel"]:not([aria-hidden="true"])');
    expect(identity.textContent).toContain('输入 Token 计数失败');
    expect(identity.textContent).toContain('供应商响应');
    expect(identity.textContent).not.toContain('model_input_count_failed');

    fireEvent.click(getRoleElement(moreInformation, 'tab', '调用方'));
    const callerPanel = getElement(
      '.gateway-trace-more [role="tabpanel"]:not([aria-hidden="true"])'
    );
    expect(callerPanel.textContent).toContain('API 密钥');
    expect(callerPanel.textContent).toContain('智能体');
    expect(callerPanel.textContent).toContain('显式标识');
    expect(callerPanel.textContent).not.toMatch(/api_key|coding_agent|user_agent/);
  });

  it('names an unknown gateway instance and span kind in Chinese instead of leaking raw codes', () => {
    const detail = {
      requestId: '20260717120000rawlabels123456',
      tenantId: 'Tenant123456',
      provider: 'sophnet',
      platformModel: 'sophnet/gpt-5.5',
      status: 'succeeded',
      stage: 'completed',
      statusCode: 200,
      createdAt: '2026-07-17T12:00:00Z',
      updatedAt: '2026-07-17T12:00:01Z',
      routeDecision: {
        gatewayRevision: 'rev-raw',
        gatewayInstance: 'future-instance'
      },
      spans: [
        {
          traceId: 'trace-raw-labels',
          spanId: 'span-future',
          name: 'gateway.request',
          kind: 'future_kind',
          status: 'ok',
          startedAt: '2026-07-17T12:00:00Z',
          endedAt: '2026-07-17T12:00:01Z',
          durationMs: 1000
        }
      ],
      stageEvents: []
    };
    traces.push(detail);
    detailTrace.data = detail;

    renderTraceStudio(
      '/tenant/traces/detail?tid=Tenant123456&request=20260717120000rawlabels123456'
    );

    const moreInformation = getElement('.gateway-trace-more');
    fireEvent.click(getRoleElement(moreInformation, 'tab', '模型与路由'));
    const routePanel = getElement(
      '.gateway-trace-more [role="tabpanel"]:not([aria-hidden="true"])'
    );
    expect(routePanel.textContent).toContain('其他实例');
    expect(routePanel.textContent).not.toContain('future-instance');
    const waterfall = getElement('.gateway-waterfall');
    expect(waterfall.textContent).toContain('其他类型');
    expect(waterfall.textContent).not.toContain('future_kind');
  });
});
