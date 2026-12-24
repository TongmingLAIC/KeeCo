import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CostByCurrency, UsageSummary } from '@keeco/shared/api';
import { TenantUsageAnalysis } from './TenantUsageAnalysis';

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
  usePlatformUsage: () => usage.current,
  useTenants: () => ({ data: [], error: null })
}));

vi.mock(
  '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend',
  () => ({
    EnterpriseUsageTrend: () => <div aria-label="trend chart" />
  })
);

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
    { currency: 'CNY', cost: '1260.00', costCents: 126000, costDecimal: '1260' }
  ] as CostByCurrency[]
};

function sampleData(): UsageSummary {
  return {
    scope: 'tenant',
    from: '2026-11-01T00:00:00.000Z',
    to: '2026-12-01T00:00:00.000Z',
    totals: { ...breakdown },
    trend: [{ bucket: '2026-11-02', ...breakdown }],
    byTenant: [{ id: 'tenant-1', label: '示例企业', ...breakdown }],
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

function renderPage() {
  return render(
    <MemoryRouter>
      <TenantUsageAnalysis onBack={() => {}} />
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

describe('TenantUsageAnalysis delivery completeness', () => {
  it('surfaces failed usage deliveries even when nothing is pending', () => {
    const data = sampleData();
    data.meta = { ...data.meta!, failedDeliveryEvents: 3 };
    usage.current.data = data;
    renderPage();
    expect(screen.getByText(/投递失败 3 次/)).toBeTruthy();
  });

  it('shows how far the oldest undelivered event lags behind', () => {
    const data = sampleData();
    data.meta = { ...data.meta!, hasMissingEvents: true, sourceLagSeconds: 5400 };
    usage.current.data = data;
    renderPage();
    expect(screen.getByText(/数据滞后 1 小时 30 分钟/)).toBeTruthy();
  });

  it('stays silent when usage is complete', () => {
    usage.current.data = sampleData();
    renderPage();
    expect(screen.queryByText(/投递失败/)).toBeNull();
    expect(screen.queryByText(/尚未归集/)).toBeNull();
    expect(screen.queryByText(/数据滞后/)).toBeNull();
  });
});
