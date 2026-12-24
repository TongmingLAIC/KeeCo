import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CostByCurrency, UsageSummary } from '@keeco/shared/api';
import PlatformUsagePage from './PlatformUsagePage';

const usage = vi.hoisted(() => ({
  current: {
    data: undefined as UsageSummary | undefined,
    error: null as (Error & { status?: number }) | null,
    isPending: false,
    isFetching: false,
    refetch: vi.fn()
  }
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePlatformUsage: () => usage.current
}));

vi.mock(
  '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend',
  () => ({
    EnterpriseUsageTrend: ({ data }: { data: Array<{ detail?: string }> }) => (
      <div aria-label="trend chart">{data.map((point) => point.detail).join(' | ')}</div>
    )
  })
);

vi.mock('html-to-image', () => ({
  toPng: vi.fn(async () => 'data:image/png;base64,AAAA')
}));

vi.mock('@keeco/components/advanced', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ChartCanvas: () => <div aria-label="trend chart" />,
  UsageNaturalPeriodControl: () => <div aria-label="period control" />
}));

const breakdown = {
  requestCount: 14,
  successCount: 13,
  failureCount: 1,
  promptTokens: 100,
  completionTokens: 40,
  totalTokens: 140,
  cachedTokens: 0,
  implicitCacheHitTokens: 5,
  explicitCacheReadTokens: 3,
  explicitCacheCreateTokens: 2,
  costCents: 0,
  costByCurrency: [
    { currency: 'CNY', cost: '1260.00', costCents: 126000, costDecimal: '1260' },
    { currency: 'USD', cost: '42.00', costCents: 4200, costDecimal: '42' }
  ] as CostByCurrency[]
};

function sampleData(): UsageSummary {
  return {
    scope: 'platform',
    from: '2026-10-25T16:00:00.000Z',
    to: '2026-11-01T16:00:00.000Z',
    totals: { ...breakdown },
    trend: [{ bucket: '2026-10-26', ...breakdown }],
    byTenant: [{ id: 'tenant-1', label: '示例企业', ...breakdown }],
    byProvider: [{ id: 'provider-1', label: '示例供应商', ...breakdown }],
    byApiKey: [{ id: 'usage:unattributed-api-key', label: '未归属 API Key', ...breakdown }],
    meta: {
      generatedAt: '2026-11-05T04:30:00.000Z',
      dataFreshnessSeconds: null,
      sourceLagSeconds: 0,
      isRecalculating: false,
      hasMissingEvents: false,
      pendingDeliveryEvents: 0,
      failedDeliveryEvents: 0,
      healthStatus: 'healthy'
    }
  };
}

let currentSearch = '';
let navigationType: ReturnType<typeof useNavigationType>;
function LocationProbe() {
  currentSearch = useLocation().search;
  navigationType = useNavigationType();
  return null;
}

function renderPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/center/usage" element={<PlatformUsagePage />} />
      </Routes>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  usage.current = {
    data: undefined,
    error: null,
    isPending: false,
    isFetching: false,
    refetch: vi.fn()
  };
});

describe('PlatformUsagePage view switching', () => {
  it('keeps the explicit distribution, period, anchor date and currency when switching views', async () => {
    usage.current.data = sampleData();
    renderPage(
      '/center/usage?metric=tokens&group=byTenant&period=month&date=2026-10-31&currency=USD'
    );
    await screen.findByRole('tab', { name: 'Token 用量' });

    fireEvent.click(screen.getByRole('tab', { name: '费用' }));

    await waitFor(() => {
      const search = new URLSearchParams(currentSearch);
      expect(search.get('metric')).toBe('cost');
      expect(navigationType).toBe('PUSH');
      // The cost view alone would default to 供应商; the explicit 企业 stays.
      expect(search.get('group')).toBe('byTenant');
      expect(search.get('period')).toBe('month');
      expect(search.get('date')).toBe('2026-10-31');
      expect(search.get('currency')).toBe('USD');
    });
  });

  it('applies each view default distribution only when no explicit choice exists', async () => {
    usage.current.data = sampleData();
    renderPage('/center/usage?metric=tokens');
    await screen.findByText('示例企业');

    fireEvent.click(screen.getByRole('tab', { name: '请求数' }));

    await waitFor(() => {
      const search = new URLSearchParams(currentSearch);
      expect(search.get('metric')).toBe('requests');
      expect(navigationType).toBe('PUSH');
      expect(search.get('group')).toBeNull();
    });
    await screen.findByText('未归属 API Key');
    expect(screen.getByText(/计量记录未提供 API Key 归因/)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '费用' }));
    await screen.findByText('示例供应商');
    expect(navigationType).toBe('REPLACE');
  });

  it('retains the selected enterprise until returning to the platform scope', async () => {
    usage.current.data = sampleData();
    renderPage('/center/usage?metric=cost&period=week&date=2026-10-26&usage_tenant=tenant-1');
    expect(await screen.findByText(/10[月/]26.*11[月/]1.*上海时间.*示例企业/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '返回用量分析' }));
    const search = new URLSearchParams(currentSearch);
    expect(search.get('usage_tenant')).toBe('tenant-1');
    expect(search.has('metric')).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: '全部企业' }));
    expect(currentSearch).toBe('?period=week&date=2026-10-26');
  });

  it('opens the cache breakdown from the Token trend', async () => {
    usage.current.data = sampleData();
    renderPage('/center/usage?metric=tokens');
    await screen.findByRole('tab', { name: 'Token 用量' });

    fireEvent.click(screen.getByRole('button', { name: '缓存明细' }));

    await screen.findByText('隐式命中');
  });

  it('offers a retry when reading the platform statistics fails', async () => {
    usage.current.error = Object.assign(new Error('network unreachable'), { status: 502 });
    usage.current.refetch.mockResolvedValue({} as never);
    renderPage('/center/usage?metric=tokens');

    const retry = await screen.findByRole('button', { name: '重试' });
    fireEvent.click(retry);
    await waitFor(() => expect(usage.current.refetch).toHaveBeenCalled());
    expect(screen.getByText('平台用量读取失败')).toBeTruthy();
  });

  it('surfaces failed usage deliveries even when the server still reports healthy', async () => {
    const data = sampleData();
    data.meta = { ...data.meta!, failedDeliveryEvents: 3 };
    usage.current.data = data;
    renderPage('/center/usage?metric=tokens');
    const notice = await screen.findByText(/投递失败 3 次/);
    expect(notice.closest('[role="status"]')?.textContent).toContain('部分用量尚未完整汇总');
  });

  it('shows how far the oldest undelivered event lags behind', async () => {
    const data = sampleData();
    data.meta = { ...data.meta!, healthStatus: 'degraded', sourceLagSeconds: 5400 };
    usage.current.data = data;
    renderPage('/center/usage?metric=tokens');
    const notice = await screen.findByText(/数据滞后 1 小时 30 分钟/);
    expect(notice.closest('[role="status"]')?.textContent).toContain('部分用量尚未完整汇总');
  });

  it('shows when usage was last successfully collected', async () => {
    const data = sampleData();
    data.meta = {
      ...data.meta!,
      healthStatus: 'degraded',
      failedDeliveryEvents: 2,
      lastSuccessfulEventAt: '2026-12-18T02:30:00Z'
    };
    usage.current.data = data;
    renderPage('/center/usage?metric=tokens');
    const notice = await screen.findByText(/最后成功归集/);
    expect(notice.textContent).toContain('2026-12-18');
  });

  it('links each enterprise in the distribution to its record', async () => {
    usage.current.data = sampleData();
    renderPage('/center/usage?metric=tokens&group=byTenant');
    expect((await screen.findByRole('link', { name: '示例企业' })).getAttribute('href')).toBe(
      '/center/workspaces?detail=tenant-1'
    );
  });

  it('shows request latency percentiles in the requests trend tooltip', async () => {
    const data = sampleData();
    data.trend = [{ bucket: '2026-10-26', ...breakdown, latencyP50Ms: 250, latencyP95Ms: 1200 }];
    usage.current.data = data;
    renderPage('/center/usage?metric=requests');
    const chart = await screen.findByLabelText('trend chart');
    expect(chart.textContent).toContain('P50 0.25 s');
    expect(chart.textContent).toContain('P95 1.2 s');
  });

  it('shows how many users were active in each requests trend bucket', async () => {
    const data = sampleData();
    data.trend = [{ bucket: '2026-10-26', ...breakdown, activeUserCount: 9 }];
    usage.current.data = data;
    renderPage('/center/usage?metric=requests');
    const chart = await screen.findByLabelText('trend chart');
    expect(chart.textContent).toContain('活跃 9 人');
  });

  it('shows each enterprise’s active user count in the distribution', async () => {
    const data = sampleData();
    data.byTenant = [{ id: 'tenant-1', label: '示例企业', activeUserCount: 12, ...breakdown }];
    usage.current.data = data;
    renderPage('/center/usage?metric=tokens&group=byTenant');
    expect((await screen.findAllByText('活跃用户')).length).toBeGreaterThan(0);
    expect(screen.getByText('12 人')).toBeTruthy();
  });

  it('keeps selected metrics when changing formats and drops an abandoned export', async () => {
    const data = sampleData();
    usage.current.data = data;
    let resolveFetch!: (value: { data: UsageSummary }) => void;
    usage.current.refetch.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      })
    );
    renderPage('/center/usage?period=week&date=2026-10-26');
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    click('导出');
    fireEvent.click(await screen.findByRole('switch', { name: '费用' }));
    click('导出 PNG');
    expect(screen.getByRole('switch', { name: '费用' }).getAttribute('aria-checked')).toBe('false');
    click('生成预览');
    expect(screen.getByRole('progressbar', { name: '读取进度' }).hasAttribute('value')).toBe(false);
    click('离开');
    fireEvent.click(await screen.findByRole('button', { name: '放弃导出' }));
    await act(async () => {
      resolveFetch({ data });
    });
    expect(screen.queryByAltText('用量洞察导出预览')).toBeNull();
    expect(usage.current.refetch).toHaveBeenCalledOnce();
    click('导出');
    expect(await screen.findByRole('button', { name: '开始导出' })).toBeTruthy();
  });
});
