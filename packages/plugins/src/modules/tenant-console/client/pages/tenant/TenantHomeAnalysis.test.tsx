import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageSummary, UsageTotals } from '@keeco/shared/api';
import { getRecentDays } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisTimeRange';
import { TenantHomeAnalysis } from './TenantHomeAnalysis';

const access = vi.hoisted(() => ({ roles: [] as string[] }));

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { roles: access.roles, tenantId: 'enterprise' } }),
  hasPermission: (roles: string[], permission: string) => roles.includes(permission)
}));
afterEach(() => {
  access.roles = [];
  cleanup();
});
const totals: UsageTotals = {
  requestCount: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cachedTokens: 0,
  implicitCacheHitTokens: 0,
  explicitCacheReadTokens: 0,
  explicitCacheCreateTokens: 0,
  costCents: 0,
  cost: 0
};
function metricCard(label: string) {
  return within(screen.getByRole('region', { name: '用量概况' }))
    .getByText(label)
    .closest('.keeco-metric-card') as HTMLElement;
}
function metric(label: string) {
  return metricCard(label).querySelector('strong')?.textContent;
}
function renderHome(
  usage?: UsageSummary,
  extra?: Partial<{
    loading: boolean;
    failed: boolean;
    memberCount: number;
    modelStatus: { loading: boolean; error: boolean; retry: () => void };
  }>
) {
  return render(
    <MemoryRouter>
      <TenantHomeAnalysis
        range={getRecentDays(7)}
        usage={usage}
        loading={extra?.loading ?? false}
        failed={extra?.failed}
        memberCount={extra?.memberCount ?? 200}
        modelStatus={extra?.modelStatus}
      />
    </MemoryRouter>
  );
}

describe('tenant home usage projection', () => {
  it('identifies cost, request volume and active users with distinct metric icons', () => {
    renderHome();
    expect(metricCard('成本').querySelector('.lucide-coins')).toBeTruthy();
    expect(metricCard('调用次数').querySelector('.lucide-activity')).toBeTruthy();
    expect(metricCard('活跃用户').querySelector('.lucide-users-round')).toBeTruthy();
  });

  it('distinguishes unavailable usage from a successful empty result', () => {
    const view = renderHome();
    expect(metricCard('调用次数').textContent).toContain('—');
    expect(metricCard('调用次数').textContent).toContain('用量暂不可用');
    expect(screen.getByRole('heading', { name: '用量暂不可用' })).toBeTruthy();
    view.unmount();
    renderHome({
      from: '',
      to: '',
      totals,
      trend: [],
      byModel: [],
      byUser: [],
      byAgent: [],
      activeUserCount: 0
    });
    expect(metric('调用次数')).toBe('0');
    expect(screen.getByText('所选日期内暂无模型调用')).toBeTruthy();
    expect(screen.queryByText('暂不可用')).toBeNull();
  });
  it('does not pass a known subtotal off as the entire period cost or fill missing metering with zero', () => {
    renderHome({
      from: '',
      to: '',
      totals: {
        ...totals,
        requestCount: 2,
        cost: '3.20',
        pricingStatus: 'partial',
        unpricedRequestCount: 1,
        missingUsageRequestCount: 1
      }
    });
    expect(metricCard('成本').textContent).toContain('部分请求未计价');
    expect(metric('成本')).toBeUndefined();
    expect(screen.getByText(/Token 总量/).textContent).toContain('—');
    expect(metric('调用次数')).toBe('2');
    expect(
      screen
        .getByText(/部分请求缺少价格/)
        .closest('[role]')
        ?.getAttribute('role')
    ).toBe('status');
    expect(screen.queryByText(/尚未归集/)).toBeNull();
  });
  it('uses the full-window caller count and keeps model and agent rankings separate', () => {
    renderHome({
      from: '',
      to: '',
      totals: { ...totals, requestCount: 120, totalTokens: 18_420_000 },
      trend: [],
      activeUserCount: 120,
      byUser: [{ ...totals, id: 'member', label: '成员甲', requestCount: 20 }],
      byModel: [{ ...totals, id: 'model', label: '模型甲', requestCount: 70 }],
      byAgent: [{ ...totals, id: 'agent', label: '智能体甲', requestCount: 50 }]
    });
    expect(screen.getByText('占 200 名成员的 60%')).toBeTruthy();
    expect(screen.getByText('18.42 M')).toBeTruthy();
    const modelSection = screen.getByRole('region', { name: '模型调用排行' });
    expect(within(modelSection).getByText('模型甲')).toBeTruthy();
    expect(within(modelSection).queryByText('智能体甲')).toBeNull();
    expect(screen.getByText('智能体甲')).toBeTruthy();
  });
  it('opens the selected model in the same period without displaying incomplete subtotals', () => {
    access.roles = ['usage.viewAll'];
    renderHome({
      from: '',
      to: '',
      totals: { ...totals, requestCount: 12 },
      byModel: [
        { ...totals, id: 'model-1', label: '模型甲', requestCount: 2 },
        {
          ...totals,
          id: 'model-2',
          label: '模型乙',
          requestCount: 10,
          missingUsageRequestCount: 1,
          pricingStatus: 'partial'
        }
      ]
    });
    const row = screen.getAllByRole('row').find((item) => item.textContent?.includes('模型乙'))!;
    expect(row.textContent).toContain('计量不完整');
    expect(row.textContent).toContain('未完整计价');
    const url = new URL(
      within(row)
        .getByRole('link', { name: /查看用量/ })
        .getAttribute('href')!,
      'http://host'
    );
    expect(url.pathname).toBe('/tenant/usage');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      tid: 'enterprise',
      period: 'week',
      distribution: 'model',
      model: 'model-2',
      metric: 'requests'
    });
  });
  it('shows dashes while the first read is in progress and does not repeat the status', () => {
    renderHome(undefined, { loading: true });
    expect(metric('成本')).toBeUndefined();
    expect(screen.getAllByText('正在加载用量')).toHaveLength(1);
    expect(screen.queryByText(/暂不可用/)).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });
  it('keeps the last model ranking when its refresh fails and retries only that read', () => {
    const retry = vi.fn();
    const view = renderHome(
      {
        from: '',
        to: '',
        totals: { ...totals, requestCount: 4 },
        byModel: [{ ...totals, id: 'model', label: '模型甲', requestCount: 4 }]
      },
      { modelStatus: { loading: false, error: true, retry } }
    );
    expect(screen.getByText('模型调用排行刷新失败，显示上次结果')).toBeTruthy();
    expect(screen.getByText('模型甲')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试排行' }));
    expect(retry).toHaveBeenCalledOnce();
    view.unmount();
    renderHome(
      { from: '', to: '', totals },
      { modelStatus: { loading: false, error: true, retry } }
    );
    expect(screen.getByRole('alert').textContent).toContain('模型调用排行加载失败');
  });
  it('shows ranking entries only for permissions granted in this enterprise', () => {
    renderHome({ from: '', to: '', totals: { ...totals, requestCount: 1 }, trend: [] });
    expect(screen.queryByRole('link', { name: '用量分析' })).toBeNull();
    expect(screen.queryByRole('link', { name: '全部成员' })).toBeNull();
    expect(screen.queryByRole('link', { name: /调用次数/ })).toBeNull();
    access.roles = ['usage.viewAll', 'user.create'];
    cleanup();
    renderHome({ from: '', to: '', totals: { ...totals, requestCount: 1 }, trend: [] });
    const usageLink = new URL(
      screen.getByRole('link', { name: '用量分析' }).getAttribute('href')!,
      'http://host'
    );
    expect(usageLink.pathname).toBe('/tenant/usage');
    expect(usageLink.searchParams.get('tid')).toBe('enterprise');
    expect(usageLink.searchParams.get('period')).toBe('week');
    expect(usageLink.searchParams.get('metric')).toBe('requests');
    expect(screen.getByRole('link', { name: '全部成员' }).getAttribute('href')).toContain(
      '/tenant/users'
    );
    expect(
      screen.getByRole('region', { name: '模型调用排行' }).querySelector('a')?.getAttribute('href')
    ).toContain('distribution=model');
  });
  it('does not report an active-user share above the member total', () => {
    renderHome(
      { from: '', to: '', totals: { ...totals, requestCount: 9 }, activeUserCount: 46 },
      { memberCount: 8 }
    );
    expect(metric('活跃用户')).toBe('46');
    expect(screen.getByText('所选日期内有调用的成员')).toBeTruthy();
    expect(screen.queryByText(/%/)).toBeNull();
  });
});
