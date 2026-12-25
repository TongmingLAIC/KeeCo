import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import type { QuotaRisk, TenantQuota } from '@keeco/shared/api';
import QuotasPage from './QuotasPage';

const quota: TenantQuota = {
  id: 'enterprise',
  tenantId: 'enterprise',
  maxUsers: 100,
  maxInstances: 10,
  maxRunningInstances: 5,
  billingCycleDay: 1,
  monthlyTokenLimit: 1_000_000,
  monthlyCostLimitCents: 50_000,
  memberMonthlyTokenLimit: 0,
  memberMonthlyCostLimitCents: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z'
};
const state = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  risks: [] as QuotaRisk[]
}));
vi.mock('@keeco/shared/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/auth')>()),
  useCan: () => true
}));
vi.mock('@keeco/shared/hooks', () => ({
  useTenantQuota: () => ({ data: quota, isFetching: false, refetch: vi.fn() }),
  useTenantUsage: () => ({
    data: {
      from: '',
      to: '',
      billingPeriod: {
        cycleDay: 1,
        key: '2026-12',
        start: '2026-11-30T16:00:00.000Z',
        end: '2026-12-31T16:00:00.000Z'
      },
      totals: { totalTokens: 900_000, cost: '120.5', pricingStatus: 'complete' }
    },
    isFetching: false,
    refetch: vi.fn()
  }),
  useQuotaRisks: () => ({ data: state.risks, isFetching: false, refetch: vi.fn() }),
  useUpdateTenantQuota: () => ({ mutateAsync: state.mutateAsync, isPending: false })
}));

afterEach(() => {
  state.mutateAsync.mockReset();
  state.risks = [];
});

function open() {
  render(
    <App>
      <MemoryRouter initialEntries={['/tenant/quotas?tid=enterprise']}>
        <ManagementScopeContext.Provider value={{ tenantId: 'enterprise' }}>
          <QuotasPage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </App>
  );
}

async function saveTokenLimit(value: string) {
  fireEvent.click(screen.getByRole('button', { name: '编辑预算' }));
  fireEvent.change(screen.getByLabelText('企业月度 Tokens'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: '保存预算' }));
  await screen.findByText('企业月度 Tokens：1,000,000 Tokens → 2,000,000 Tokens');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }));
  });
}

it('shows how a quota risk handles overage so the reviewer knows the consequence', () => {
  state.risks = [
    {
      tenantId: 'enterprise',
      subjectType: 'team',
      subjectId: 'team-1',
      subjectLabel: '研发团队',
      month: '2026-12',
      tokenLimit: 1_000_000,
      costLimitCents: 50_000,
      usedTokens: 900_000,
      usedCostCents: 45_000,
      tokenPercent: 90,
      costPercent: 90,
      triggeredLevel: 90,
      overagePolicy: 'block',
      primarySource: 'tokens',
      recommendedAction: 'monitor'
    }
  ];
  render(
    <App>
      <MemoryRouter initialEntries={['/tenant/quotas?tid=enterprise&risk=team:team-1']}>
        <ManagementScopeContext.Provider value={{ tenantId: 'enterprise' }}>
          <QuotasPage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </App>
  );
  expect(screen.getByText('超额处理')).toBeTruthy();
  expect(screen.getByText('拦截超额调用')).toBeTruthy();
  expect(screen.getByText('触发阈值')).toBeTruthy();
  expect(screen.getByText('推荐处理')).toBeTruthy();
  expect(screen.getByText('继续观察')).toBeTruthy();
});

it('shows the billing-period consumption against the enterprise budget', () => {
  open();
  expect(screen.getByText('900,000')).toBeTruthy();
  expect(screen.getByText('上限 1,000,000 Tokens · 已用 90%')).toBeTruthy();
  expect(screen.getByText('上限 ¥500.00 · 已用 24%')).toBeTruthy();
  expect(screen.getByText('12-01 — 12-31')).toBeTruthy();
});

it('dates the enterprise budget by creation and last update', () => {
  open();
  // TenantQuota carries createdAt and updatedAt; the footer showed only the last
  // update and dropped when the budget was first set.
  expect(screen.getByText(/2026\/9\/1/)).toBeTruthy();
  expect(screen.getByText(/最近更新/)).toBeTruthy();
});

it('confirms and sends only the changed budget fields', async () => {
  state.mutateAsync.mockResolvedValue(quota);
  open();
  await saveTokenLimit('2000000');
  await waitFor(() =>
    expect(state.mutateAsync).toHaveBeenCalledWith({ monthlyTokenLimit: 2_000_000 })
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: '保存预算' })).toBeNull());
});

it('keeps the form open and reports a rejected save', async () => {
  state.mutateAsync.mockRejectedValue(new Error('预算数值无效'));
  open();
  await saveTokenLimit('2000000');
  expect(await screen.findByText('预算未保存：预算数值无效')).toBeTruthy();
  expect(screen.getByRole('button', { name: '保存预算' })).toBeTruthy();
});

it('names an unknown overage policy and recommended action in Chinese', () => {
  state.risks = [
    {
      tenantId: 'enterprise',
      subjectType: 'future_subject' as QuotaRisk['subjectType'],
      subjectId: 'team-2',
      subjectLabel: '',
      month: '2026-12',
      tokenLimit: 1_000_000,
      costLimitCents: 50_000,
      usedTokens: 900_000,
      usedCostCents: 45_000,
      tokenPercent: 90,
      costPercent: 90,
      triggeredLevel: 90,
      overagePolicy: 'future_policy' as QuotaRisk['overagePolicy'],
      primarySource: 'tokens',
      recommendedAction: 'future_action'
    }
  ];
  render(
    <App>
      <MemoryRouter initialEntries={['/tenant/quotas?tid=enterprise&risk=future_subject:team-2']}>
        <ManagementScopeContext.Provider value={{ tenantId: 'enterprise' }}>
          <QuotasPage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </App>
  );
  expect(screen.getByText('按默认策略处理')).toBeTruthy();
  expect(screen.getByText('按额度策略处理')).toBeTruthy();
  expect(screen.getAllByText('其他对象').length).toBeGreaterThan(0);
  expect(screen.queryByText(/future_/)).toBeNull();
});
