import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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

// The page's own logic is the target; chart canvas, period picker and export
// flow are covered by their shared-component suites.
vi.mock('@keeco/components/advanced', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ChartCanvas: () => <div aria-label="trend chart" />,
  UsageNaturalPeriodControl: () => <div aria-label="period control" />,
  UsageInsightExportButton: () => <button type="button">导出</button>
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
function LocationProbe() {
  currentSearch = useLocation().search;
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
      expect(search.get('group')).toBeNull();
    });
    await screen.findByText('未归属 API Key');
    expect(screen.getByText(/计量记录未提供 API Key 归因/)).toBeTruthy();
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

  it('links each enterprise in the distribution to its record', async () => {
    usage.current.data = sampleData();
    renderPage('/center/usage?metric=tokens&group=byTenant');
    expect((await screen.findByRole('link', { name: '示例企业' })).getAttribute('href')).toBe(
      '/center/workspaces?detail=tenant-1'
    );
  });
});
