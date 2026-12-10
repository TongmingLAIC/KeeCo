import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageSummary, UsageTotals } from '@keeco/shared/api';
import { ConsoleHomeAnalysis } from './ConsoleHomeAnalysis';
import { getRecentDays } from './analysisTimeRange';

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
function renderHome(
  usage?: UsageSummary,
  extra?: Partial<{
    loading: boolean;
    failed: boolean;
    modelStatus: { loading: boolean; error: boolean; retry: () => void };
  }>
) {
  return render(
    <MemoryRouter>
      <ConsoleHomeAnalysis
        range={getRecentDays(7)}
        usage={usage}
        loading={extra?.loading ?? false}
        failed={extra?.failed}
        memberCount={200}
        modelStatus={extra?.modelStatus}
      />
    </MemoryRouter>
  );
}

describe('console home usage projection', () => {
  it('distinguishes unavailable usage from a successful empty result', () => {
    const view = renderHome();
    expect(
      screen.getByText('本期调用').closest('section')?.querySelector('strong')?.textContent
    ).toBe('—');
    expect(screen.getAllByText('数据暂不可用')).toHaveLength(4);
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
    expect(
      screen.getByText('本期调用').closest('section')?.querySelector('strong')?.textContent
    ).toBe('0');
    expect(screen.getByText('暂无模型用量')).toBeTruthy();
    expect(screen.queryByText('数据暂不可用')).toBeNull();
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
    const metric = (label: string) =>
      screen.getByText(label).closest('section')?.querySelector('strong')?.textContent;
    expect(metric('本期成本')).toBe('—');
    expect(metric('本期 Token')).toBe('—');
    expect(metric('本期调用')).toBe('2');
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
    expect(screen.getByText('占成员 60%')).toBeTruthy();
    expect(screen.getByText('18.42 M')).toBeTruthy();
    const modelSection = screen.getByText('模型用量').closest('section')!;
    expect(within(modelSection).getByText('模型甲')).toBeTruthy();
    expect(within(modelSection).queryByText('智能体甲')).toBeNull();
    expect(screen.getByText('智能体甲')).toBeTruthy();
    expect(within(modelSection).getByText('调用')).toBeTruthy();
  });
  it('shows dashes while the first read is in progress and does not repeat the status', () => {
    renderHome(undefined, { loading: true });
    expect(
      screen.getByText('本期成本').closest('section')?.querySelector('strong')?.textContent
    ).toBe('—');
    expect(screen.getAllByText('正在加载用量')).toHaveLength(1);
    expect(screen.queryByText('数据暂不可用')).toBeNull();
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
    expect(screen.getByText('模型排行刷新失败，显示上次结果')).toBeTruthy();
    expect(screen.getByText('模型甲')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试排行' }));
    expect(retry).toHaveBeenCalledOnce();
    view.unmount();
    renderHome(undefined, { failed: true, modelStatus: { loading: false, error: true, retry } });
    expect(screen.getByRole('alert').textContent).toContain('模型排行加载失败');
    expect(screen.queryByText('按调用次数排序')).toBeNull();
  });
  it('shows ranking entries only for permissions granted in this enterprise', () => {
    renderHome({ from: '', to: '', totals: { ...totals, requestCount: 1 }, trend: [] });
    expect(screen.queryByRole('link', { name: '用量明细' })).toBeNull();
    expect(screen.queryByRole('link', { name: '成员' })).toBeNull();
    expect(screen.getByRole('link', { name: '模型' })).toBeTruthy();
    access.roles = ['usage.viewAll', 'user.create'];
    cleanup();
    renderHome({ from: '', to: '', totals: { ...totals, requestCount: 1 }, trend: [] });
    expect(screen.getByRole('link', { name: '用量明细' }).getAttribute('href')).toContain(
      '/tenant/usage'
    );
    expect(screen.getByRole('link', { name: '成员' }).getAttribute('href')).toContain(
      '/tenant/users'
    );
  });
});
