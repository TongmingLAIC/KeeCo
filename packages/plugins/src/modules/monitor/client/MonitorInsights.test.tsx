import type { MonitorEffort, MonitorPerformance, MonitorRunMetrics } from '@keeco/contracts';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TaskEffort } from './MonitorEffort';
import { Diagnostics, Trends } from './MonitorInsights';
import { combineReports, compareRuns, periodCounts } from './monitorMetrics';

const calls = {
  modelCalls: 1,
  toolCalls: 2,
  failedTools: 1,
  readCalls: 2,
  repeatedReads: 0,
  partial: false,
  tokens: 100,
  costs: [{ currency: 'USD', costDecimal: '0.000000000001' }]
};

const run: MonitorRunMetrics = {
  ...calls,
  runId: 'a',
  sessionId: 's',
  title: '示例',
  model: 'model-a',
  status: 'succeeded',
  createdAt: '2026-12-11T10:00:00Z',
  elapsedMs: 200,
  toolWallMs: 30,
  modelWallMs: 100,
  firstReadMs: 15,
  tools: [{ name: 'files.read', calls: 2, failed: 1, repeatedReads: 0, wallMs: 30 }]
};
const report: MonitorPerformance = {
  usageVisible: true,
  generatedAt: '2026-12-13T10:00:00Z',
  since: run.createdAt,
  limit: 50,
  truncated: false,
  runs: [run],
  summary: { ...calls, completed: 1, succeeded: 1, running: 0, p50Ms: 200, p95Ms: 200 }
};

it('withdraws previously loaded usage when a later page denies access', () => {
  const result = combineReports([
    report,
    { ...report, usageVisible: false, runs: [run, { ...run, runId: 'b' }] }
  ])!;
  expect(result.usageVisible).toBe(false);
  expect(result.runs).toHaveLength(2);
  expect(result.summary).toMatchObject({ tokens: null, costs: [] });
  expect(result.runs.every((r) => r.tokens === null && !r.costs.length)).toBe(true);
  expect(run.tokens).toBe(100);
});

it('compares tasks by first result and hides effort usage with the other usage', () => {
  const effort: MonitorEffort = {
    requests: 9,
    assistRequests: 1,
    resends: 0,
    unmetered: 1,
    costs: [{ currency: 'USD', costDecimal: '0.000000000045' }],
    unpricedRequests: 2,
    inputTokens: 1000,
    outputTokens: 50,
    cachedTokens: 250,
    toolBytes: { first: 1024, peak: 2048 },
    result: { kind: 'change', name: 'office.transact' },
    requestsToResult: 4,
    verified: true,
    closingRequests: 2,
    confirmations: 0,
    answers: 1,
    followUps: 0,
    redone: false
  };
  const reply = {
    ...effort,
    result: { kind: 'reply' },
    requestsToResult: 9,
    verified: null,
    closingRequests: null
  } as const;
  const runs: MonitorRunMetrics[] = [
    { ...run, effort },
    { ...run, runId: 'b', effort: { ...effort, requestsToResult: 6, verified: false } },
    { ...run, runId: 'c', effort: reply },
    { ...run, runId: 'd' }
  ];
  const groups = compareRuns(runs, 'result', false);
  expect(
    Object.fromEntries(groups.map((g) => [g.label, [g.count, g.toResult, g.closing]]))
  ).toEqual({ 'office.transact': [2, 4, 2], reply: [1, 9, null], undefined: [1, null, null] });
  const view = render(<Trends report={{ ...report, runs }} onTrace={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '成果' }));
  expect(screen.getByText('1 / 2')).toBeTruthy();
  expect(screen.getByRole('button', { name: '仅回复' })).toBeTruthy();
  view.rerender(<TaskEffort effort={effort} usage />);
  expect(screen.getByText('第 4 次请求')).toBeTruthy();
  expect(screen.getByText('改动均已核验')).toBeTruthy();
  expect(screen.getByText('1 次请求用量未知')).toBeTruthy();
  expect(screen.getByText('缓存读取 25%')).toBeTruthy();
  expect(screen.getByText('USD 0.000000000045')).toBeTruthy();
  expect(screen.getByText('2 次请求未计价')).toBeTruthy();
  view.rerender(<TaskEffort effort={effort} usage={false} />);
  expect(screen.queryByText('USD 0.000000000045')).toBeNull();
  expect(screen.queryByText('输入 Token')).toBeNull();
  const restricted = combineReports([
    { ...report, runs },
    { ...report, usageVisible: false }
  ])!.runs[0]!.effort;
  expect(restricted).toMatchObject({
    requests: 9,
    inputTokens: null,
    cachedTokens: null,
    unmetered: null
  });
  expect(restricted).not.toHaveProperty('costs');
  expect(restricted).not.toHaveProperty('unpricedRequests');
});

it('groups exact costs by currency, keeps running tasks out of percentiles and never charges tools for model usage', () => {
  const runs: MonitorRunMetrics[] = [
    run,
    { ...run, runId: 'b', elapsedMs: 500, status: 'canceled' },
    {
      ...run,
      runId: 'c',
      elapsedMs: 800,
      status: 'running',
      costs: [{ currency: 'CNY', costDecimal: '1.50' }]
    }
  ];
  expect(compareRuns(runs, 'model', false)[0]).toMatchObject({
    count: 3,
    completed: 2,
    succeeded: 1,
    failed: 0,
    p50Ms: 200,
    p95Ms: 500,
    tokens: 300,
    costs: [
      { currency: 'USD', costDecimal: '0.000000000002' },
      { currency: 'CNY', costDecimal: '1.500000000000' }
    ]
  });
  expect(compareRuns(runs, 'tool', false)[0]).toMatchObject({
    p95Ms: 30,
    toolFailures: 3,
    toolCalls: 6,
    tokens: null,
    costs: []
  });
});

it('groups renamed revisions by agent ID, separating debug runs and reporting incomplete usage', () => {
  const agentProfile = {
    kind: 'installed',
    agentId: 'writer',
    name: '撰稿人',
    revisionId: 'r2'
  } as const;
  const runs: MonitorRunMetrics[] = [
    { ...run, agentProfile },
    {
      ...run,
      runId: 'b',
      tokens: null,
      agentProfile: { ...agentProfile, name: '旧名称', revisionId: 'r1' }
    },
    { ...run, runId: 'c', agentProfile: { kind: 'debug', agentId: 'writer', name: '撰稿人' } },
    { ...run, runId: 'd', agentProfile: { kind: 'default' } },
    { ...run, runId: 'e' }
  ];
  render(<Trends report={{ ...report, runs }} onTrace={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '智能体' }));
  const group = screen.getByRole('button', { name: '撰稿人' });
  expect(within(group.closest('tr')!).getByText('覆盖 1 / 2 项')).toBeTruthy();
  expect(screen.getByRole('button', { name: '撰稿人 · 调试' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'KeeCo' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '未记录智能体' })).toBeTruthy();
  fireEvent.click(group);
  expect(screen.getAllByRole('button', { name: /查看执行过程/ })).toHaveLength(2);
  expect(screen.getByText(/旧名称/)).toBeTruthy();
});

it('keeps unloaded days distinct from days without activity', () => {
  const runs: MonitorRunMetrics[] = [
    run,
    { ...run, runId: 'b', createdAt: report.generatedAt, status: 'running' }
  ];
  expect(periodCounts({ ...report, runs }, false).map((p) => p.count)).toEqual([1, 0, 1]);
  expect(periodCounts({ ...report, runs, nextCursor: 'more' }, false).map((p) => p.count)).toEqual([
    1, 1
  ]);
});

it('opens the selected diagnostic at the matching task and phase', async () => {
  const onTrace = vi.fn();
  const issue: MonitorRunMetrics = {
    ...run,
    diagnostics: [
      { code: 'failures', value: 1 },
      { code: 'repeat', value: 1 }
    ]
  };
  render(<Diagnostics report={{ ...report, runs: [issue] }} onTrace={onTrace} />);
  fireEvent.click(screen.getByRole('button', { name: '查看失败步骤' }));
  expect(onTrace).toHaveBeenLastCalledWith(issue, 'tool-failed');
  fireEvent.click(screen.getByRole('button', { name: /查看其他诊断项/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /重复读取 1 次/ }));
  expect(onTrace).toHaveBeenLastCalledWith(issue, 'repeat');
  expect(onTrace).toHaveBeenCalledTimes(2);
  fireEvent.click(
    within(screen.getByRole('group', { name: '筛选诊断项' })).getByRole('button', {
      name: '重复读取'
    })
  );
  fireEvent.click(screen.getByRole('button', { name: /定位步骤/ }));
  expect(onTrace).toHaveBeenLastCalledWith(issue, 'repeat');
});

it('opens grouped tasks and withdraws usage columns for a restricted report', () => {
  const onTrace = vi.fn();
  const view = render(<Trends report={report} onTrace={onTrace} />);
  fireEvent.click(screen.getByRole('button', { name: 'model-a' }));
  fireEvent.click(screen.getByRole('button', { name: /查看执行过程/ }));
  expect(onTrace).toHaveBeenLastCalledWith(run, undefined);
  expect(screen.getByRole('columnheader', { name: 'Token 用量' })).toBeTruthy();
  view.rerender(<Trends report={{ ...report, usageVisible: false }} onTrace={onTrace} />);
  expect(screen.queryByText('Token 用量')).toBeNull();
  expect(screen.queryByText(/USD/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '工具' }));
  fireEvent.click(screen.getByRole('button', { name: 'files.read' }));
  fireEvent.click(screen.getByRole('button', { name: /查看执行过程/ }));
  expect(onTrace).toHaveBeenLastCalledWith(run, 'tool');
});

it('distinguishes time outside calls from waiting and isolates failed model requests', () => {
  const onTrace = vi.fn();
  const issue: MonitorRunMetrics = {
    ...run,
    diagnostics: [
      { code: 'long-wait', value: 45000 },
      { code: 'model-failures', value: 1 }
    ]
  };
  render(<Diagnostics report={{ ...report, runs: [issue] }} onTrace={onTrace} />);
  fireEvent.click(screen.getByRole('button', { name: '查看失败步骤' }));
  expect(onTrace).toHaveBeenLastCalledWith(issue, 'model-failed');
  fireEvent.click(
    within(screen.getByRole('group', { name: '筛选诊断项' })).getByRole('button', {
      name: '其他耗时过长'
    })
  );
  fireEvent.click(screen.getByRole('button', { name: /定位步骤/ }));
  expect(onTrace).toHaveBeenLastCalledWith(issue, 'other');
});

it('keeps the full connected model identifier in the expanded group and omits empty cost columns', () => {
  const model =
    'connected/01234567-c034-71cc-bb81-426d201743cb/01234567-71cc-4722-a3ef-83987cd8ce73';
  render(
    <Trends
      report={{
        ...report,
        summary: { ...report.summary, costs: [] },
        runs: [{ ...run, model, costs: [] }]
      }}
      onTrace={vi.fn()}
    />
  );
  expect(screen.queryByText('已计价费用')).toBeNull();
  const toggle = screen.getByRole('button', { name: '模型 · 7cd8ce73' });
  expect(toggle.textContent).not.toContain('connected/');
  fireEvent.click(toggle);
  expect(screen.getByText(model)).toBeTruthy();
});
