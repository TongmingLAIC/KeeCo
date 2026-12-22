import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import UsagePage from './UsagePage';
import type { CostGroup, CostReport } from './cost/costReport';

vi.mock('@keeco/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/api')>();
  return { ...actual, apiGet: vi.fn() };
});

function group(overrides: Partial<CostGroup> = {}): CostGroup {
  return {
    id: null,
    label: null,
    requests: 4,
    attempts: 5,
    success: 3,
    failure: 1,
    input: 1_200_000,
    output: null,
    tokens: 1_500_000,
    implicitRead: 150,
    explicitRead: null,
    cacheWrite: null,
    missingTokens: 1,
    missingCost: 1,
    missingRate: 1,
    missingRateCurrencies: ['USD'],
    directBilling: 0,
    costs: [
      { currency: 'CNY', amount: '148.20' },
      { currency: 'USD', amount: '4' }
    ],
    ...overrides
  };
}

const report: CostReport = {
  tenantId: 'enterprise',
  generatedAt: '2026-11-06T04:30:00.000Z',
  billingPeriod: null,
  summary: group(),
  trend: [group({ id: '2026-11-06' })],
  byAgent: [group({ requests: 2, label: null })],
  byModel: []
};

beforeEach(() => {
  // Keep the fixture's reporting day inside the page's default week.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(report.generatedAt));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function open(path = '/', data = report) {
  vi.mocked(apiGet).mockResolvedValue(data);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ManagementScopeContext.Provider value={{ tenantId: 'enterprise' }}>
          <UsagePage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it('keeps original usage visible when the exchange rate and metering are missing', async () => {
  open();
  expect(await screen.findByText('¥148.20（部分）')).toBeTruthy();
  expect(screen.getByText('另有 US$4.00 · 各币种分别汇总')).toBeTruthy();
  expect(screen.getAllByText('¥148.20 · US$4.00（部分）').length).toBeGreaterThan(0);
  expect(screen.getByText('输入 1,200,000 · 输出 未返回（部分）')).toBeTruthy();
  expect(screen.getByText(/1 次调用缺少结算汇率/)).toBeTruthy();
  expect(screen.getByText(/1 次调用的 Token 未返回/)).toBeTruthy();
  expect(screen.getByText(/调用 5 次/)).toBeTruthy();
  expect(screen.getByText('Tokens · 千').textContent).toBe('Tokens · 千');

  fireEvent.click(screen.getByRole('tab', { name: '费用' }));
  expect(screen.getByText('CNY · 元')).toBeTruthy();
  expect(
    screen.getByText(
      '趋势为 CNY；USD 合计 US$4.00 单独列示，未直接相加。USD 缺少结算汇率，原金额仍按原币种列示。'
    )
  ).toBeTruthy();

  fireEvent.click(screen.getByRole('link', { name: '查看明细' }));
  expect(screen.getByRole('heading', { level: 1, name: '统计缺口' })).toBeTruthy();
  expect(screen.getByText('1 次调用 · USD')).toBeTruthy();
  expect(screen.getByText('¥148.20 · US$4.00（部分）')).toBeTruthy();
  expect(screen.getByText('1,500,000（部分）')).toBeTruthy();
  expect(screen.getByText('Tokens；费用按原币种')).toBeTruthy();
  expect(screen.getByText('近 7 天')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByRole('heading', { level: 1, name: '用量分析' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: /Token 用量/ }));
  expect(screen.getByRole('heading', { name: 'Token 构成' })).toBeTruthy();
  expect(screen.getAllByText('未返回').length).toBeGreaterThan(0);
  expect(screen.getByText('缓存为独立细项，不将这些数字再次加到总 Tokens。')).toBeTruthy();
});

it('reports a complete ledger and preserves the selected metric when returning', async () => {
  open('/', {
    ...report,
    summary: group({ missingCost: 0, missingRate: 0, missingTokens: 0, missingRateCurrencies: [] }),
    byAgent: [group({ id: 'agent-1', label: '发布协调员' })]
  });
  fireEvent.click(await screen.findByRole('tab', { name: '请求数' }));
  fireEvent.click(screen.getByRole('link', { name: '统计缺口' }));
  expect(screen.getByText('当前范围内未发现统计缺口。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByRole('tab', { name: '请求数' }).getAttribute('aria-selected')).toBe('true');
});

it('locates a model from the overview and allows clearing just this filter', async () => {
  open('/tenant/usage?distribution=model&model=second', {
    ...report,
    byModel: [group({ id: 'first', label: '模型甲' }), group({ id: 'second', label: '模型乙' })]
  });
  expect(await screen.findByText('模型乙')).toBeTruthy();
  expect(screen.queryByText('模型甲')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看全部模型' }));
  expect(screen.getByText('模型甲')).toBeTruthy();
  expect(screen.getByText('模型乙')).toBeTruthy();
});
