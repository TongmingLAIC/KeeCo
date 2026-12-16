import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  buildUsageCallVolumeQueryParams,
  type UsageCallVolumePeriod,
  type UsageInsightMetric
} from '@keeco/components/advanced';
import { useUsageInsightControls } from './UsageInsightHelpers';

describe('useUsageInsightControls', () => {
  it('keeps every time, metric, date, section, team, and member combination intact', () => {
    const periods: UsageCallVolumePeriod[] = ['day', 'week', 'month', 'year'];
    const metrics: UsageInsightMetric[] = ['tokens', 'cost', 'requests'];
    const sections = 'totals,trend_basic,by_team';
    const usageScope = { teamId: 'team-a', userId: 'user-a' };
    const { result } = renderHook(() =>
      useUsageInsightControls('tokens', sections, 'month', usageScope)
    );

    for (const [periodIndex, period] of periods.entries()) {
      for (const [metricIndex, metric] of metrics.entries()) {
        const anchorDate = new Date(2026, periodIndex + metricIndex, 10 + metricIndex, 12);

        act(() => {
          result.current.setPeriod(period);
          result.current.setActiveMetric(metric);
          result.current.setAnchorDate(anchorDate);
        });

        expect(result.current.queryParams).toEqual({
          ...buildUsageCallVolumeQueryParams(period, anchorDate, metric, sections),
          ...usageScope
        });
      }
    }
  });
});
