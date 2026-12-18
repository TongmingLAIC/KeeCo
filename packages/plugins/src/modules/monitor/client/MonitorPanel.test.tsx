import type { MonitorPerformance, MonitorRunMetrics, MonitorStep } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import { apiQuery } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { createMonitorUIPlugin, monitorCatalogDetail, monitorProjection } from './index';
import MonitorPanel from './MonitorPanel';

vi.mock('@keeco/shared/api/client', () => ({ apiQuery: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { accountId: 'owner', tenantId: 'tenant' } })
}));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

const counters = {
  modelCalls: 3,
  toolCalls: 4,
  failedTools: 1,
  readCalls: 4,
  repeatedReads: 1,
  tokens: null,
  costs: [
    { currency: 'USD', costDecimal: '0.000000000010' },
    { currency: 'CNY', costDecimal: '12.3000' }
  ],
  partial: false
};
const run: MonitorRunMetrics = {
  ...counters,
  title: '核对两份报告',
  runId: 'task-1',
  sessionId: 'session-1',
  createdAt: '2026-12-14T12:00:00Z',
  model: 'fixture-model',
  status: 'succeeded',
  elapsedMs: 300_000,
  modelWallMs: 185_000,
  toolWallMs: 211_000,
  firstReadMs: 250,
  segments: [
    { phase: 'model', startMs: 0, elapsedMs: 185000 },
    { phase: 'tool', startMs: 89000, elapsedMs: 211000 },
    { phase: 'wait', startMs: 20000, elapsedMs: 5000 },
    { phase: 'wait', startMs: 23000, elapsedMs: 10000 }
  ],
  tools: [
    { name: 'web.fetch', calls: 3, failed: 1, repeatedReads: 1, wallMs: 210_000 },
    { name: 'web.search', calls: 1, failed: 0, repeatedReads: 0, wallMs: 1000 }
  ]
};
const report: MonitorPerformance = {
  generatedAt: '2026-12-14T12:05:00Z',
  since: '2026-12-07T12:05:00Z',
  limit: 50,
  truncated: false,
  runs: [run],
  summary: { ...counters, completed: 1, succeeded: 1, running: 0, p50Ms: 300_000, p95Ms: 300_000 }
};

const timelineBase = { run, runId: run.runId, sessionId: run.sessionId, createdAt: run.createdAt };
const timelinePath = '/api/v1/agent-activity/monitor/task-1/timeline';
const trajectoryPath =
  '/market/plugins?plugin=%40keeco%2Fplugins%2Fmonitor&runId=task-1&sessionId=session-1&itemId=reply%3Atwo';
const reply = (itemId: string, seq: string): MonitorStep => ({
  runId: run.runId,
  id: 'step-' + seq,
  startedAt: run.createdAt,
  phase: 'output',
  event: {
    eventId: itemId + ':receipt',
    itemId,
    seq,
    type: 'agent.message.committed',
    occurredAt: run.createdAt,
    process: {
      version: 1,
      kind: 'assistant',
      role: 'answer',
      runId: run.runId,
      status: 'succeeded'
    }
  }
});

function mount(path = '/') {
  const client = new QueryClient();
  const panel = (scopeKey: string) => (
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <MonitorPanel scopeKey={scopeKey} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(panel('first'));
  return () => view.rerender(panel('second'));
}

it('filters task statistics and diagnostics by the executing agent, independently of its name or model', async () => {
  const agentProfile = {
    kind: 'installed',
    agentId: 'writer-1',
    name: '审校',
    revisionId: 'r1'
  } as const;
  const issue = {
    ...run,
    agentProfile,
    status: 'failed',
    diagnostics: [{ code: 'failures', value: 1 }]
  };
  vi.mocked(apiQuery).mockResolvedValueOnce({
    ...report,
    runs: [
      issue,
      {
        ...run,
        runId: 'other',
        title: '另一项任务',
        agentProfile: { ...agentProfile, agentId: 'writer-2' }
      },
      { ...run, runId: 'unrecorded', title: '未署名任务' }
    ]
  });
  mount();
  await screen.findByText('另一项任务');
  fireEvent.click(await screen.findByRole('button', { name: /筛选任务/ }));
  const filters = within(await screen.findByRole('dialog', { name: '筛选任务' }));
  fireEvent.mouseDown(filters.getByRole('combobox', { name: '筛选智能体' }));
  fireEvent.click(await screen.findByText(/审校 · writer-1 · 1/));
  expect(screen.getByText('另一项任务')).toBeTruthy();
  fireEvent.click(filters.getByRole('button', { name: '应用筛选' }));
  expect(screen.getByText('0 项成功 · 1 项失败 · 0 项取消')).toBeTruthy();
  expect(screen.queryByText('另一项任务')).toBeNull();
  expect(screen.queryByText('未署名任务')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '效率诊断' }));
  expect(screen.getByRole('button', { name: /筛选任务 · 审校 · writer-1/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: '定位步骤 · ' + run.title })).toBeTruthy();
  expect(apiQuery).toHaveBeenCalledOnce();
});

it('shows measured wall time, individual tool failures, costs and the source session', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce(report)
    .mockResolvedValueOnce({ ...timelineBase, steps: [] });
  mount();
  const title = await screen.findByText(run.title);
  expect(apiQuery).toHaveBeenCalledWith(
    '/api/v1/agent-activity/monitor',
    expect.objectContaining({
      query: { days: 7 },
      signal: expect.any(AbortSignal),
      inheritTenantScope: false
    })
  );
  expect(screen.getByRole('img', { name: '≥ 60 秒 · 1' })).toBeTruthy();
  expect(apiQuery).toHaveBeenCalledOnce();
  fireEvent.click(title);
  const details = within(await screen.findByRole('region', { name: '任务详情' }));
  expect(details.getByText('3m 05s')).toBeTruthy();
  expect(details.getByText('3m 31s')).toBeTruthy();
  expect(details.getByText('13s')).toBeTruthy();
  expect(details.getByText(/4 次，重复 1 次（25%） · 首次成功读取 · 250ms/)).toBeTruthy();
  expect(details.getByText('USD 0.00000000001 · CNY 12.3')).toBeTruthy();
  expect(details.getByText('Token 用量').nextElementSibling?.textContent).toBe('未记录');
  const fetchRow = details.getByText('web.fetch').closest('tr')!;
  expect(
    within(fetchRow)
      .getAllByRole('cell')
      .map((cell) => cell.textContent)
  ).toEqual(['3', '1', '1', '3m 30s']);
  expect(screen.getByRole('link', { name: '打开会话' }).getAttribute('href')).toBe(
    '/session/session-1'
  );
});

it('clears prior data on revocation, retries and never carries a report across owners or periods', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce(report)
    .mockRejectedValueOnce(new ApiError(403, '已撤销'))
    .mockResolvedValueOnce(report)
    .mockResolvedValueOnce({ ...report, runs: [] })
    .mockResolvedValueOnce(report);
  const switchOwner = mount();
  await screen.findByText(run.title);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByText('暂无查看权限');
  expect(screen.queryByText(run.title)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText(run.title);
  switchOwner();
  expect(screen.queryByText(run.title)).toBeNull();
  await screen.findByText('这段时间还没有任务记录');
  expect(screen.getByRole('link', { name: '管理 System One' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Fsystem-one'
  );
  fireEvent.click(screen.getByRole('button', { name: /筛选任务/ }));
  const filter = within(await screen.findByRole('dialog', { name: '筛选任务' }));
  fireEvent.click(filter.getByRole('button', { name: '查看近 30 天的全部任务' }));
  fireEvent.click(filter.getByRole('button', { name: '应用筛选' }));
  await screen.findByText(run.title);
  expect(apiQuery).toHaveBeenLastCalledWith(
    '/api/v1/agent-activity/monitor',
    expect.objectContaining({ query: { days: 30 } })
  );
});

it('refreshes live measurements, excludes unfinished tasks from the distribution, and pauses on request', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...report,
      runs: [{ ...run, status: 'running', partial: true, firstReadMs: null }],
      summary: {
        ...counters,
        running: 1,
        completed: 0,
        succeeded: 0,
        p50Ms: null,
        p95Ms: null,
        partial: true
      }
    })
    .mockResolvedValue(report);
  mount();
  await screen.findByText('任务结束后会显示耗时分布。');
  expect(screen.getByText(/部分任务记录不完整/)).toBeTruthy();
  expect(screen.queryByRole('img', { name: '≥ 60 秒 · 1' })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  await screen.findByRole('img', { name: '≥ 60 秒 · 1' });
  fireEvent.click(screen.getByRole('switch', { name: '自动刷新' }));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(apiQuery).toHaveBeenCalledTimes(2);
});

it('retains the reply target through activation, only queries the active slot and aborts on disposal', async () => {
  const root = new Context(),
    registry = new UISurfaceRegistry(root);
  const fiber = registry
    .scope(root, {
      bundledPluginKey: monitorProjection.key,
      moduleId: monitorProjection.key,
      version: monitorProjection.version,
      generation: 'fixture'
    })
    .plugin(createMonitorUIPlugin());
  await fiber;
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [reply('reply:one', '1')],
      nextCursor: 'more'
    })
    .mockImplementation(() => new Promise(() => {}));
  const client = new QueryClient();
  const catalog = (active: boolean) => {
    const detail = monitorCatalogDetail({
      pkg: { packageKey: '@keeco/plugins/monitor', digest: 'monitor' },
      serverIds: [],
      matchingIds: [],
      installed: true,
      enabledId: undefined,
      active,
      localOwner: false,
      management: false,
      manageAccounts: false,
      busy: false,
      onInstall: vi.fn(),
      onManage: vi.fn(),
      hostAccountConnection: null
    });
    return (
      <MemoryRouter initialEntries={[trajectoryPath]}>
        <QueryClientProvider client={client}>
          <UISurfaceProvider value={registry}>
            {detail?.body}
            {detail?.runtimeView}
          </UISurfaceProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  };
  const view = render(catalog(false));
  expect(screen.getByText('启用 KeeCo Monitor 后可查看任务的执行轨迹。')).toBeTruthy();
  expect(apiQuery).not.toHaveBeenCalled();
  view.rerender(catalog(true));
  await waitFor(() => expect(apiQuery).toHaveBeenCalledTimes(2));
  expect(apiQuery).toHaveBeenLastCalledWith(
    timelinePath,
    expect.objectContaining({ query: { cursor: 'more' } })
  );
  const signal = vi.mocked(apiQuery).mock.calls[1]![1]?.signal;
  expect(signal?.aborted).toBe(false);
  await act(() => fiber.dispose());
  expect(signal?.aborted).toBe(true);
});

it('combines unique runs across pages, pauses historical refresh and compares the loaded sample', async () => {
  const current = {
    ...run,
    strategy: 'adaptive',
    version: 'v2',
    diagnostics: [{ code: 'parallel', value: 1350 }]
  };
  const previous = {
    ...run,
    title: '查找资料',
    runId: 'task-2',
    model: 'alt-model',
    strategy: 'fixed',
    version: 'v1',
    createdAt: '2026-12-11T12:00:00Z',
    status: 'failed',
    elapsedMs: 220_000,
    diagnostics: [{ code: 'no-progress', value: 3 }]
  };
  const first = { ...report, runs: [current], truncated: true, nextCursor: 'older' };
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.mocked(apiQuery)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...report, runs: [current, previous] })
    .mockResolvedValue(first);
  mount();
  fireEvent.click(await screen.findByText('加载更早任务'));
  await screen.findByText(previous.title);
  expect(apiQuery).toHaveBeenLastCalledWith(
    '/api/v1/agent-activity/monitor',
    expect.objectContaining({ query: { days: 7, cursor: 'older' } })
  );
  expect(screen.getByText('已加载任务').nextElementSibling?.textContent).toBe('2');
  expect(screen.getByText('USD 0.00000000002 · CNY 24.6')).toBeTruthy();
  expect(screen.getByText('典型耗时 P50').nextElementSibling?.textContent).toBe('3m 40s');
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(apiQuery).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('link', { name: '效率诊断' }));
  expect(screen.getByText('并行重叠 1.4s')).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole('group', { name: '筛选诊断项' })).getByRole('button', {
      name: '连续重复或失败'
    })
  );
  expect(screen.queryByText(current.title)).toBeNull();
  expect(screen.getAllByText('连续重复或失败 3 次').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('link', { name: '对比趋势' }));
  const dimensions = within(screen.getByRole('group', { name: '对比维度' }));
  fireEvent.click(dimensions.getByRole('button', { name: '工具' }));
  const fetch = screen.getByRole('button', { name: 'web.fetch' });
  const tool = within(fetch.closest('tr')!);
  expect(tool.getAllByText('3m 30s')).toHaveLength(2);
  expect(tool.getByText('1 / 2')).toBeTruthy();
  expect(tool.getByText('33.3% (2/6)')).toBeTruthy();
  for (const [label, value] of [
    ['模型', previous.model],
    ['执行策略', previous.strategy],
    ['上下文版本', previous.version]
  ] as const) {
    fireEvent.click(dimensions.getByRole('button', { name: label }));
    expect(screen.getByRole('button', { name: value })).toBeTruthy();
  }
  fireEvent.click(screen.getByRole('switch', { name: '自动刷新' }));
  await screen.findByText('加载更早任务');
  expect(screen.queryByText(previous.version)).toBeNull();
});

it('links a readable retry reason to the exact step and searches model errors by explanation or code', async () => {
  const code = 'connected_model_unavailable';
  const base = { runId: run.runId, startedAt: run.createdAt };
  vi.mocked(apiQuery).mockResolvedValueOnce({
    ...timelineBase,
    run: { ...run, status: 'failed' },
    steps: [
      {
        ...base,
        id: 'model',
        phase: 'model',
        requests: [
          {
            requestId: 'r1',
            startedAt: run.createdAt,
            status: 'failed',
            errorCode: 'provider_timeout'
          }
        ]
      },
      { ...base, id: 'retry', phase: 'retry', errorCode: code }
    ]
  });
  mount('/market/plugins?runId=task-1&sessionId=session-1&stage=detail');
  fireEvent.click(
    await screen.findByRole('link', { name: /最近一次异常.*第 2 步.*模型服务暂时不可用/ })
  );
  const info = within(await screen.findByRole('complementary', { name: '步骤详情' }));
  expect(info.getByText('第 2 步')).toBeTruthy();
  expect(
    info.getByText('所选企业模型当前不可用。请查看企业资源与授权，或选择其他模型。')
  ).toBeTruthy();
  expect(info.getByRole('button', { name: '复制错误码' }).getAttribute('title')).toBe(code);
  const search = screen.getByPlaceholderText('搜索已加载步骤');
  for (const term of ['模型服务暂时不可用', '企业资源与授权', code]) {
    fireEvent.change(search, { target: { value: term } });
    const row = screen.getByRole('listitem');
    expect(row.textContent).toContain('模型服务暂时不可用');
    expect(row.textContent).not.toContain(code);
  }
  fireEvent.change(search, { target: { value: 'provider_timeout' } });
  expect(screen.getByRole('listitem').textContent).toContain('模型服务响应超时');
  expect(info.getByText('模型响应超时，请重新发送。')).toBeTruthy();
});

it('loads the timeline on demand and keeps child and recovery details when a page is retried', async () => {
  const model = {
    runId: run.runId,
    id: 'step-1',
    phase: 'model',
    startedAt: run.createdAt,
    name: run.model,
    status: 'failed',
    errorCode: 'request_timeout',
    elapsedMs: 5000,
    requests: [
      { requestId: 'r1', startedAt: run.createdAt, status: 'failed', errorCode: 'no_route' },
      {
        requestId: 'r2',
        startedAt: run.createdAt,
        status: 'succeeded',
        recovery: true,
        firstReasoningMs: 0,
        firstTextMs: 420,
        cachedTokens: 24
      }
    ]
  };
  const child = {
    id: 'step-2',
    phase: 'tool',
    startedAt: run.createdAt,
    name: 'web.fetch',
    status: 'succeeded',
    runId: 'child-1',
    parentRunId: run.runId,
    read: true,
    repeatedRead: true
  };
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({ ...timelineBase, steps: [model], nextCursor: 'more-steps' })
    .mockRejectedValueOnce(new ApiError(500, '暂不可用'))
    .mockResolvedValueOnce({ ...timelineBase, steps: [child] });
  mount('/market/plugins?runId=task-1&sessionId=session-1&stage=trace');
  const details = within(await screen.findByRole('complementary', { name: '步骤详情' }));
  expect(apiQuery).toHaveBeenCalledOnce();
  expect(apiQuery).toHaveBeenLastCalledWith(
    timelinePath,
    expect.objectContaining({ query: {}, signal: expect.any(AbortSignal), cache: 'no-store' })
  );
  expect(details.getByText('已超时')).toBeTruthy();
  const retry = within(details.getByText('模型请求 2 · 恢复请求').closest('section')!);
  expect(retry.getByText('首次推理输出').nextElementSibling?.textContent).toBe('0ms');
  expect(retry.getByText('首次文本输出').nextElementSibling?.textContent).toBe('420ms');
  expect(retry.getByText('缓存读取 Token').nextElementSibling?.textContent).toBe('24');
  fireEvent.click(screen.getByText('加载后续步骤'));
  await screen.findByText('下一页加载失败，已保留当前记录。');
  expect(screen.getByText(/no_route/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  const item = await screen.findByRole('button', { name: /子任务 1 · 工具调用/ });
  expect(apiQuery).toHaveBeenLastCalledWith(
    timelinePath,
    expect.objectContaining({ query: { cursor: 'more-steps' } })
  );
  fireEvent.click(item);
  expect(screen.getByText('父任务 ID').nextElementSibling?.textContent).toBe(run.runId);
  fireEvent.click(screen.getByRole('button', { name: '异常' }));
  expect(screen.getByText('匹配 1 / 已加载 2 步')).toBeTruthy();
  expect(screen.queryByText('父任务 ID')).toBeNull();
  expect(details.getByText('request_timeout')).toBeTruthy();
});

it('aborts a pending detail on return and withdraws the dashboard on deactivation during paging', async () => {
  vi.mocked(apiQuery).mockImplementation(async (path, options) => {
    if (path === timelinePath) return new Promise<never>(() => {});
    if (options?.query?.cursor) throw new ApiError(503, '已停用');
    return { ...report, nextCursor: 'next', truncated: true };
  });
  mount();
  fireEvent.click(await screen.findByText(run.title));
  const signal = vi.mocked(apiQuery).mock.calls[1]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('link', { name: '返回任务概览' }));
  expect(signal?.aborted).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: '加载更早任务' }));
  await screen.findByText('依赖服务暂不可用');
  expect(screen.queryByText(run.title)).toBeNull();
});

it('links each visible reply back to the original and reuses all detail pages for the full timeline', async () => {
  const first = reply('reply:one', '1');
  const final = reply('reply:two', '3');
  const resultRun = { ...run, result: final.event! };
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({ ...report, runs: [resultRun] })
    .mockResolvedValueOnce({ ...timelineBase, run: resultRun, steps: [first], nextCursor: 'more' })
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [{ ...reply('reasoning', '2'), reply: false }, final]
    });
  mount();
  fireEvent.click(await screen.findByText(run.title));
  expect((await screen.findByRole('link', { name: '打开会话' })).getAttribute('href')).toBe(
    '/session/session-1?highlightItem=reply%3Atwo'
  );
  expect(
    (await screen.findByRole('link', { name: /第 2 条回复/ })).getAttribute('aria-current')
  ).toBe('step');
  expect(apiQuery).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('link', { name: '完整时间线' }));
  const picker = within(await screen.findByRole('group', { name: '定位回复' }));
  const buttons = picker.getAllByRole('button');
  expect(buttons).toHaveLength(2);
  for (const [index, id] of ['one', 'two'].entries()) {
    fireEvent.click(buttons[index]!);
    const route = '/session/session-1?highlightItem=reply%3A' + id;
    expect(screen.getByRole('link', { name: '返回会话' }).getAttribute('href')).toBe(route);
    expect(screen.getByRole('link', { name: '定位原文' }).getAttribute('href')).toBe(route);
  }
  expect(apiQuery).toHaveBeenCalledTimes(3);
});

it('focuses a first-page reply when the plugin becomes interactive', async () => {
  vi.mocked(apiQuery).mockResolvedValueOnce({ ...timelineBase, steps: [reply('reply:two', '2')] });
  const { container } = render(
    <div inert>
      <MemoryRouter initialEntries={[trajectoryPath]}>
        <QueryClientProvider client={new QueryClient()}>
          <MonitorPanel scopeKey="loading" />
        </QueryClientProvider>
      </MemoryRouter>
    </div>
  );
  const current = await screen.findByRole('listitem', { current: 'step' });
  const target = within(current).getByRole('button');
  expect(document.activeElement).not.toBe(target);
  container.firstElementChild!.removeAttribute('inert');
  await waitFor(() => expect(document.activeElement).toBe(target));
});

it('opens the precise reply across pages without loading recent runs and links back to the same message', async () => {
  const step = { runId: run.runId, startedAt: run.createdAt };
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [
        reply('reply:one', '1'),
        { ...step, id: 'context', phase: 'context', evidence: ['报告.pdf'] }
      ],
      nextCursor: 'more'
    })
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [
        { ...step, id: 'checkpoint', phase: 'persist', recoveryPoint: 'checkpoint-2' },
        { ...step, id: 'model', phase: 'model', name: run.model, costs: counters.costs },
        reply('reply:two', '3')
      ],
      nextCursor: 'later'
    })
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [{ ...step, id: 'end', phase: 'run', name: 'run.settled' }]
    })
    .mockResolvedValueOnce(report);
  mount(trajectoryPath);
  const back = await screen.findByRole('link', { name: '返回会话' });
  expect(back.getAttribute('href')).toBe('/session/session-1?highlightItem=reply%3Atwo');
  await waitFor(() => expect(apiQuery).toHaveBeenCalledTimes(3));
  expect(apiQuery).toHaveBeenLastCalledWith(
    timelinePath,
    expect.objectContaining({ query: { cursor: 'later' } })
  );
  expect(apiQuery).toHaveBeenNthCalledWith(1, timelinePath, expect.objectContaining({ query: {} }));
  expect(apiQuery).toHaveBeenNthCalledWith(
    2,
    timelinePath,
    expect.objectContaining({ query: { cursor: 'more' } })
  );
  const current = screen.getByRole('listitem', { current: 'step' });
  expect(within(current).getByRole('button')).toBe(document.activeElement);
  const info = within(screen.getByRole('complementary', { name: '步骤详情' }));
  expect(info.getByText('#3 · reply:two:receipt')).toBeTruthy();
  expect(info.getByText('第 5 步')).toBeTruthy();
  expect(screen.getByText('任务结算')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '模型' }));
  expect(info.getByText('USD 0.00000000001 · CNY 12.3')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '参考资料' }));
  expect(info.getByText('报告.pdf')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '恢复位置' }));
  expect(info.getByText('checkpoint-2')).toBeTruthy();
  const output = screen.getByRole('button', { name: '回复' });
  output.focus();
  fireEvent.click(output);
  expect(info.getByText('#3 · reply:two:receipt')).toBeTruthy();
  expect(document.activeElement).toBe(output);
  fireEvent.click(screen.getByRole('link', { name: '返回任务概览' }));
  await screen.findByText(run.title);
});

it('redacts prior call and request usage when a later timeline page revokes usage visibility', async () => {
  const model = {
    id: 'm',
    runId: run.runId,
    phase: 'model',
    startedAt: run.createdAt,
    tokens: 4321,
    costs: counters.costs,
    requests: [
      {
        requestId: 'm-request',
        startedAt: run.createdAt,
        status: 'succeeded',
        inputTokens: 4210,
        outputTokens: 111,
        cachedTokens: 2020,
        costs: counters.costs
      }
    ]
  };
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...timelineBase,
      usageVisible: true,
      steps: [model],
      nextCursor: 'more'
    })
    .mockResolvedValueOnce({
      ...timelineBase,
      usageVisible: false,
      steps: [reply('reply:two', '2')]
    });
  mount('/market/plugins?runId=task-1&sessionId=session-1&stage=trace');
  const details = within(await screen.findByRole('complementary', { name: '步骤详情' }));
  expect(details.getByText('4321')).toBeTruthy();
  expect(details.getByText('2020')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '加载后续步骤' }));
  await screen.findByText('已加载 2 步');
  expect(details.queryAllByText(/^(4321|4210|111|2020|USD .*)$/)).toHaveLength(0);
  expect(details.getByText(/m-request/)).toBeTruthy();
});

it('suspends reply lookup on a paging failure and clears the trajectory on revocation', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [reply('reply:one', '1')],
      nextCursor: 'more'
    })
    .mockRejectedValueOnce(new ApiError(500, '暂不可用'))
    .mockResolvedValueOnce({ ...timelineBase, steps: [reply('reply:two', '2')] })
    .mockRejectedValueOnce(new ApiError(403, '已撤销'));
  mount(trajectoryPath);
  const retry = await screen.findByRole('button', { name: '重试' });
  expect(apiQuery).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('listitem')).toBeNull();
  fireEvent.click(retry);
  await screen.findByRole('listitem', { current: 'step' });
  fireEvent.click(screen.getByRole('button', { name: '刷新时间线' }));
  await screen.findByText('暂无查看权限');
  expect(screen.queryByRole('listitem')).toBeNull();
});

it.each(['different-session', run.sessionId])(
  'cannot substitute a different session or reply (%s)',
  async (sessionId) => {
    vi.mocked(apiQuery).mockResolvedValueOnce({
      ...timelineBase,
      sessionId,
      steps: [reply(sessionId === run.sessionId ? 'reply:one' : 'reply:two', '1')],
      ...(sessionId !== run.sessionId ? { nextCursor: 'more' } : {})
    });
    mount(trajectoryPath);
    await screen.findByText('无法匹配这条回复和任务。');
    expect(apiQuery).toHaveBeenCalledOnce();
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByRole('link', { name: '返回会话' })).toBeNull();
  }
);

it('shows only authorized Chat events when a reply has no readable execution ledger', async () => {
  const visible = reply('reply:two', '3').event!;
  const hidden = reply('reply:one', '2').event!;
  const other = reply('elsewhere', '4').event!;
  const page = {
    items: [
      {
        sessionId: run.sessionId,
        itemId: visible.itemId,
        kind: 'agent_message',
        contribution: {
          runId: run.runId,
          agentId: 'writer',
          revisionId: 'historical',
          name: '历史署名'
        },
        payload: {
          runId: run.runId,
          text: 'private answer',
          agentProfile: { agentId: 'unverified', name: '其他名称' }
        }
      }
    ],
    conversationEvents: [
      visible,
      { ...hidden, process: { ...hidden.process, visibility: 'trajectory' } },
      { ...other, process: { ...other.process, runId: 'other' } }
    ],
    policyRevision: 1
  };
  vi.mocked(apiQuery)
    .mockRejectedValueOnce(new ApiError(404, 'run_not_found'))
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce(new ApiError(403, 'denied'));
  mount(trajectoryPath);
  await screen.findByText(/这里只显示原回复/);
  const info = within(screen.getByRole('complementary'));
  expect(info.getByText('历史署名')).toBeTruthy();
  expect(info.getByRole('button', { name: '复制智能体版本 ID' }).getAttribute('title')).toBe(
    'historical'
  );
  expect(screen.queryByText('其他名称')).toBeNull();
  expect(screen.getByRole('link', { name: '定位原文' }).getAttribute('href')).toBe(
    '/session/session-1?highlightItem=reply%3Atwo'
  );
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.queryByText('private answer')).toBeNull();
  expect(screen.queryByRole('link', { name: '任务详情' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '刷新时间线' }));
  await screen.findByText('暂无查看权限');
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(apiQuery).toHaveBeenCalledTimes(3);
});

it('filters decision fallbacks across tasks and opens the matching supervision receipt', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      ...report,
      runs: [
        {
          ...run,
          decisions: [
            { point: 'session.context', disposition: 'cooldown', count: 1 },
            { point: 'workflow.intent', disposition: 'fallback', count: 1 }
          ]
        },
        {
          ...run,
          runId: 'another',
          title: '正常任务',
          decisions: [{ point: 'session.capabilities', disposition: 'adopted', count: 2 }]
        }
      ]
    })
    .mockResolvedValueOnce({
      ...timelineBase,
      steps: [
        reply('reply:one', '1'),
        {
          runId: run.runId,
          id: 'decision-1',
          phase: 'decision',
          startedAt: run.createdAt,
          status: 'failed',
          decision: {
            point: 'session.context',
            status: 'failed',
            provider: 'jev',
            disposition: 'cooldown',
            reason: 'cooldown'
          }
        },
        {
          runId: run.runId,
          id: 'workflow',
          callId: 'graph',
          phase: 'decision',
          startedAt: run.createdAt,
          status: 'abstained',
          decision: {
            point: 'workflow.intent',
            status: 'abstained',
            provider: 'jev',
            disposition: 'fallback',
            reason: 'uncertain'
          }
        },
        {
          runId: run.runId,
          id: 'original-model',
          callId: 'graph',
          phase: 'model',
          startedAt: run.createdAt,
          name: 'workflow-model',
          status: 'succeeded',
          elapsedMs: 2000
        }
      ]
    });
  mount();
  expect(await screen.findByText(/主任务共 4 次 · 采纳 2 次 · 回退 2 次/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '只看回退' }));
  expect(screen.queryByText('正常任务')).toBeNull();
  fireEvent.click(screen.getByText(run.title));
  const info = within(await screen.findByRole('complementary'));
  expect(info.getByText('上下文与记忆筛选')).toBeTruthy();
  expect(info.getByText('Jev')).toBeTruthy();
  expect(info.getByText('连续失败，暂停调用并沿用原方案')).toBeTruthy();
  fireEvent.click(screen.getByText('工作流意图分支'));
  expect(info.getByText('分支判断把握不足，已交回原模型')).toBeTruthy();
  fireEvent.click(info.getByRole('button', { name: '查看模型调用' }));
  expect(info.getByText('workflow-model')).toBeTruthy();
});

it('commits the chosen comparison only on apply, then drills into tool usage', async () => {
  vi.mocked(apiQuery).mockResolvedValue(report);
  mount('/?monitorView=comparison');
  const picker = await screen.findByRole('button', { name: /对比维度 · 时段/ });
  fireEvent.click(picker);
  const dialog = within(await screen.findByRole('dialog', { name: '对比维度' }));
  fireEvent.mouseDown(dialog.getByRole('combobox', { name: '分组方式' }));
  fireEvent.click(await screen.findByText('工具', { selector: '.ant-select-item-option-content' }));
  expect(screen.queryByRole('button', { name: 'web.fetch' })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '应用对比' }));
  expect(await screen.findByRole('button', { name: 'web.fetch' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /对比维度 · 工具/ })).toBeTruthy();
  expect(apiQuery).toHaveBeenCalledTimes(1);
});

it('counts each finished run in one time interval and omits ongoing tasks', async () => {
  const durations = [4999, 5000, 10000, 20000, 30000, 60000];
  vi.mocked(apiQuery).mockResolvedValueOnce({
    ...report,
    runs: [
      ...durations.map((elapsedMs) => ({ ...run, runId: String(elapsedMs), elapsedMs })),
      { ...run, runId: 'active', status: 'running', elapsedMs: 5000 }
    ]
  });
  mount();
  await screen.findByRole('img', { name: '< 5 秒 · 1' });
  for (const label of ['5–10 秒', '10–20 秒', '20–30 秒', '30–60 秒', '≥ 60 秒']) {
    expect(screen.getByRole('img', { name: label + ' · 1' })).toBeTruthy();
  }
});
