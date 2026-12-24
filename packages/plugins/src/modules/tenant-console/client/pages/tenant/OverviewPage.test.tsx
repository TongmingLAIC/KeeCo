import { App, ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import dayjs from 'dayjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { UsageQueryParams, UsageSummary, UsageTotals } from '@keeco/shared/api';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import OverviewPage from './OverviewPage';

const chooseScope = vi.hoisted(() => vi.fn(async () => undefined));
const refetch = vi.hoisted(() => vi.fn());
const modelRefetch = vi.hoisted(() => vi.fn());
const usageHook = vi.hoisted(() => vi.fn());

vi.mock('@keeco/shared/hooks', () => ({
  useTenantUsage: (params?: UsageQueryParams) => usageHook(params),
  useUsersTable: () => ({
    data: { pagination: { total: 128 } },
    error: null
  })
}));

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: {
      accountId: 'account-1',
      tenantId: 'tenant-1',
      roles: ['workspace.access', 'usage.viewAll', 'user.create']
    }
  }),
  hasPermission: (roles: string[], permission: string) => roles.includes(permission)
}));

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

const usageState: {
  data?: UsageSummary;
  error: { status: number; message: string } | null;
  isLoading: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
} = {
  data: undefined,
  error: null,
  isLoading: false,
  isFetching: false,
  dataUpdatedAt: 0
};
const modelState: {
  data?: UsageSummary;
  error: { status: number; message: string } | null;
  isFetching: boolean;
} = { data: undefined, error: null, isFetching: false };

function renderHome() {
  return render(
    <ConfigProvider>
      <App>
        <ManagementToolbarContext.Provider
          value={{ name: '示例企业 · 研发', busy: false, chooseScope }}
        >
          <MemoryRouter initialEntries={['/console?tid=tenant-1']}>
            <OverviewPage />
          </MemoryRouter>
        </ManagementToolbarContext.Provider>
      </App>
    </ConfigProvider>
  );
}

function metric(label: string) {
  return within(screen.getByRole('region', { name: '用量概况' }))
    .getByText(label)
    .closest('.keeco-metric-card')
    ?.querySelector('strong')?.textContent;
}

function totalsQuery() {
  const calls = usageHook.mock.calls.filter((call) =>
    String(call[0]?.sections).includes('trend_basic')
  );
  return calls.at(-1)?.[0] as UsageQueryParams;
}

describe('enterprise console home', () => {
  beforeEach(() => {
    sessionStorage.clear();
    usageHook.mockReset();
    refetch.mockReset();
    modelRefetch.mockReset();
    chooseScope.mockClear();
    usageState.data = undefined;
    usageState.error = null;
    usageState.isLoading = false;
    usageState.isFetching = false;
    usageState.dataUpdatedAt = 0;
    modelState.data = undefined;
    modelState.error = null;
    modelState.isFetching = false;
    usageHook.mockImplementation((params?: UsageQueryParams) =>
      String(params?.sections).includes('by_model')
        ? {
            ...modelState,
            refetch: modelRefetch,
            isLoading: modelState.isFetching,
            dataUpdatedAt: 0
          }
        : { ...usageState, refetch }
    );
  });
  afterEach(cleanup);

  it('switches the date, then restores that enterprise range after leaving the page', () => {
    usageState.data = {
      from: '',
      to: '',
      totals: { ...totals, requestCount: 3 },
      trend: [],
      billingPeriod: {
        cycleDay: 6,
        key: '2026-11',
        start: '2026-10-05T16:00:00.000Z',
        end: '2026-11-05T16:00:00.000Z'
      }
    };
    renderHome();
    expect(screen.getByRole('button', { name: '本月' }).getAttribute('aria-pressed')).toBe('true');
    expect(dayjs(totalsQuery().from).isSame(dayjs().startOf('month'), 'day')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '最近 7 天' }));
    expect(screen.getByRole('button', { name: '最近 7 天' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(dayjs(totalsQuery().from).isSame(dayjs().subtract(6, 'day'), 'day')).toBe(true);
    expect(totalsQuery().period).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: '本账期' }));
    expect(screen.getByRole('button', { name: '本账期' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(totalsQuery()).toEqual(expect.objectContaining({ period: 'billing', interval: 'day' }));
    cleanup();
    usageHook.mockClear();
    renderHome();
    expect(screen.getByRole('button', { name: '本账期' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(totalsQuery().period).toBe('billing');
  });

  it('keeps the selected range when a read fails and retries that read', () => {
    usageState.error = { status: 500, message: 'Usage permission required' };
    renderHome();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('用量读取失败');
    expect(alert.textContent).not.toContain('Usage permission required');
    expect(metric('调用次数')).toBeUndefined();
    expect(screen.queryByText('正在加载用量')).toBeNull();
    expect(screen.getByRole('button', { name: '本月' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '最近 7 天' }));
    expect(screen.getByRole('button', { name: '最近 7 天' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(dayjs(totalsQuery().from).isSame(dayjs().subtract(6, 'day'), 'day')).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('用量读取失败');
    expect(metric('成本')).toBeUndefined();
  });

  it('keeps the previous result visible when a refresh fails', () => {
    usageState.dataUpdatedAt = Date.parse('2026-11-07T01:30:00.000Z');
    usageState.data = {
      from: '',
      to: '',
      totals: { ...totals, requestCount: 14246, totalTokens: 18_420_000, cost: '2486.32' },
      trend: [
        { ...totals, bucket: '2026-11-07', requestCount: 10, successCount: 10, failureCount: 0 }
      ],
      activeUserCount: 86
    };
    usageState.error = { status: 503, message: 'temporarily unavailable' };
    renderHome();
    expect(screen.getByRole('alert').textContent).toContain(
      `刷新失败，当前显示 ${dayjs(usageState.dataUpdatedAt).format('MM-DD HH:mm')} 的结果。`
    );
    expect(metric('调用次数')?.replace(/\D/g, '')).toBe('14246');
    expect(screen.getByText(/Token 总量/).textContent).toContain('18.42 M');
    expect(screen.queryByText('temporarily unavailable')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('does not present a partial subtotal as complete metering', () => {
    usageState.data = {
      from: '',
      to: '',
      totals: {
        ...totals,
        requestCount: 2,
        totalTokens: 80,
        cost: '3.20',
        pricingStatus: 'partial',
        unpricedRequestCount: 1,
        missingUsageRequestCount: 1
      },
      trend: []
    };
    modelState.error = { status: 502, message: 'ranking failed' };
    renderHome();
    expect(metric('成本')).toBeUndefined();
    expect(screen.getByText(/Token 总量/).textContent).toContain('—');
    expect(metric('调用次数')).toBe('2');
    expect(screen.getByText(/部分请求缺少价格/)).toBeTruthy();
    expect(screen.getByText(/部分请求缺少 Token 计量/)).toBeTruthy();
    expect(screen.queryByText(/￥3\.20/)).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('模型调用排行加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重试排行' }));
    expect(modelRefetch).toHaveBeenCalledOnce();
    expect(refetch).not.toHaveBeenCalled();
  });

  it('shows an authorized empty range as zero and denies an unauthorized enterprise', () => {
    usageState.data = {
      from: '',
      to: '',
      totals,
      trend: [],
      byModel: [],
      byUser: [],
      byAgent: [],
      activeUserCount: 0
    };
    modelState.data = usageState.data;
    const view = renderHome();
    expect(metric('调用次数')).toBe('0');
    expect(metric('成本')).toBe('￥0.00');
    expect(screen.getByText('所选日期内暂无调用')).toBeTruthy();
    expect(screen.getByText('所选日期内暂无模型调用')).toBeTruthy();
    view.unmount();
    sessionStorage.clear();
    usageState.data = undefined;
    usageState.error = { status: 403, message: 'Usage permission required' };
    renderHome();
    expect(screen.getByRole('heading', { level: 1, name: '企业总览' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '无权查看当前企业的用量' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '用量概况' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '选择其他企业' }));
    expect(chooseScope).toHaveBeenCalledOnce();
    expect(screen.getByRole('link', { name: '返回工作区' }).getAttribute('href')).toBe('/');
  });

  it('restores a stored preset as the current period rather than the dates it once covered', () => {
    sessionStorage.setItem(
      'keeco.console-home.range:account-1:tenant-1',
      JSON.stringify({
        preset: 'month',
        from: '2020-01-01T00:00:00.000Z',
        to: '2020-01-31T00:00:00.000Z'
      })
    );
    renderHome();
    expect(screen.getByRole('button', { name: '本月' }).getAttribute('aria-pressed')).toBe('true');
    expect(dayjs(totalsQuery().from).isSame(dayjs().startOf('month'), 'day')).toBe(true);
  });

  it('restores a stored preset as the current period rather than the dates it once covered', () => {
    sessionStorage.setItem(
      'keeco.console-home.range:account-1:tenant-1',
      JSON.stringify({
        preset: 'month',
        from: '2020-01-01T00:00:00.000Z',
        to: '2020-01-31T00:00:00.000Z'
      })
    );
    renderHome();
    expect(screen.getByRole('button', { name: '本月' }).getAttribute('aria-pressed')).toBe('true');
    expect(dayjs(totalsQuery().from).isSame(dayjs().startOf('month'), 'day')).toBe(true);
  });
});
