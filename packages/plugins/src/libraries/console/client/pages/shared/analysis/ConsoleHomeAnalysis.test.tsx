import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { UsageSummary } from '@keeco/shared/api';
import {
  HomeRequestsMetric,
  HomeTrendPanel,
  HomeUsageFeedback,
  homeUsageFigures
} from './ConsoleHomeAnalysis';
import { getRecentDays } from './analysisTimeRange';

afterEach(cleanup);

function usageSummary(failedDeliveryEvents: number, sourceLagSeconds = 0): UsageSummary {
  return {
    from: '2026-11-01T00:00:00.000Z',
    to: '2026-12-01T00:00:00.000Z',
    totals: {
      requestCount: 14,
      promptTokens: 100,
      completionTokens: 40,
      totalTokens: 140,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreateTokens: 0,
      costCents: 0
    },
    meta: {
      generatedAt: '2026-11-05T04:30:00.000Z',
      dataFreshnessSeconds: null,
      sourceLagSeconds,
      isRecalculating: false,
      hasMissingEvents: false,
      pendingDeliveryEvents: 0,
      failedDeliveryEvents,
      healthStatus: 'healthy'
    }
  };
}

it('reports failed usage deliveries even when nothing is pending', () => {
  const figures = homeUsageFigures({
    usage: usageSummary(3),
    range: getRecentDays(7),
    loading: false
  });
  render(
    <MemoryRouter>
      <HomeUsageFeedback figures={figures} />
    </MemoryRouter>
  );
  expect(screen.getByText(/投递失败 3 次/)).toBeTruthy();
});

it('reports how far the oldest undelivered event lags behind', () => {
  const figures = homeUsageFigures({
    usage: usageSummary(0, 5400),
    range: getRecentDays(7),
    loading: false
  });
  render(
    <MemoryRouter>
      <HomeUsageFeedback figures={figures} />
    </MemoryRouter>
  );
  expect(screen.getByText(/数据滞后 1 小时 30 分钟/)).toBeTruthy();
});

it('keeps denied usage inside its own panels and offers a retry', () => {
  const retry = vi.fn();
  const figures = homeUsageFigures({
    range: getRecentDays(7),
    loading: false,
    denied: true,
    onRetry: retry
  });
  render(
    <MemoryRouter>
      <HomeRequestsMetric figures={figures} />
      <HomeTrendPanel figures={figures} link={() => undefined} emptyDescription="" />
    </MemoryRouter>
  );
  expect(screen.getByText('无权查看用量', { selector: '.keeco-metric-card *' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '无权查看用量' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
});
