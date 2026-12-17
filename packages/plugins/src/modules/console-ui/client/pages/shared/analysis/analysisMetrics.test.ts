import { describe, expect, it } from 'vitest';
import type { UsageTrendPoint } from '@keeco/shared/api';
import {
  activeCallerCount,
  activityHeatLevel,
  activityHeatRatio,
  activeUserCallVolumeRanking,
  activeUserTrendPoints,
  agentActivityCount,
  averageActiveUsers,
  averagePointValues,
  dailyAverage,
  enumerateTrendBuckets,
  fillTrendPoints,
  rankBreakdown,
  rankingSource,
  resolveTrendChartMode,
  sparklineYDomain,
  successRate,
  sumBreakdown,
  trendToPoints,
  formatAxisValue
} from './analysisMetrics';
import { getTimeDistance } from './analysisTimeRange';

describe('resolveTrendChartMode', () => {
  it('maps checkbox selections to chart modes', () => {
    expect(resolveTrendChartMode(['column'])).toBe('column');
    expect(resolveTrendChartMode(['area'])).toBe('area');
    expect(resolveTrendChartMode(['column', 'area'])).toBe('both');
  });
});

describe('formatAxisValue', () => {
  it('formats cost axis ticks as yuan (not count-style K on raw costCents)', () => {
    expect(formatAxisValue(50, 'cost')).toBe('￥50');
    expect(formatAxisValue(1.23, 'cost')).toBe('￥1.23');
    expect(formatAxisValue(13_000, 'cost')).toBe('￥1.3万');
    expect(formatAxisValue(1_250, 'cost')).toBe('￥1.3K');
    expect(formatAxisValue(5_000, 'requests')).toBe('5.0K');
    expect(formatAxisValue(9_951, 'cost')).toBe('￥1.0万');
    expect(formatAxisValue(99_999_500, 'cost')).toBe('￥1.0亿');
    expect(formatAxisValue(999_950, 'requests')).toBe('1.0M');
  });
});

const sampleTrend: UsageTrendPoint[] = [
  {
    bucket: '2026-07-01T00:00:00.000Z',
    requestCount: 100,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 1000,
    cachedTokens: 0,
    implicitCacheHitTokens: 0,
    explicitCacheReadTokens: 0,
    explicitCacheCreateTokens: 0,
    costCents: 50,
    cost: 0.5,
    successCount: 90,
    failureCount: 10,
    activeUserCount: 4
  },
  {
    bucket: '2026-07-02T00:00:00.000Z',
    requestCount: 200,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 3000,
    cachedTokens: 0,
    implicitCacheHitTokens: 0,
    explicitCacheReadTokens: 0,
    explicitCacheCreateTokens: 0,
    costCents: 150,
    cost: 1.5,
    successCount: 180,
    failureCount: 20,
    activeUserCount: 6
  }
];

describe('analysisMetrics', () => {
  it('maps trend points for the selected metric', () => {
    expect(trendToPoints(sampleTrend, 'requests').map((p) => p.y)).toEqual([100, 200]);
    expect(trendToPoints(sampleTrend, 'cost').map((p) => p.y)).toEqual([0.5, 1.5]);
    expect(dailyAverage(sampleTrend, 'tokens')).toBe(2000);
    expect(dailyAverage(sampleTrend, 'cost')).toBe(1);
    expect(successRate(sampleTrend)).toBe(90);
    expect(activeUserTrendPoints(sampleTrend, 'day').map((p) => p.y)).toEqual([4, 6]);
    expect(averageActiveUsers(sampleTrend)).toBe(5);
  });

  it('fills a complete axis even when buckets have no data', () => {
    const today = getTimeDistance('today');
    const hours = enumerateTrendBuckets(today, 'hour');
    expect(hours.length).toBe(24);

    const filled = fillTrendPoints([], today, 'hour', () => 0);
    expect(filled).toHaveLength(24);
    expect(filled.every((point) => point.y === 0)).toBe(true);
    expect(sparklineYDomain(filled)).toEqual([0, 1]);
    expect(averagePointValues(filled)).toBe(0);

    const year = getTimeDistance('year');
    expect(enumerateTrendBuckets(year, 'month')).toHaveLength(12);
  });

  it('ranks breakdown items by metric', () => {
    const ranked = rankBreakdown(
      [
        {
          id: 'a',
          label: '模型 A',
          requestCount: 10,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 100,
          cachedTokens: 0,
          implicitCacheHitTokens: 0,
          explicitCacheReadTokens: 0,
          explicitCacheCreateTokens: 0,
          costCents: 1,
          cost: 0.01
        },
        {
          id: 'b',
          label: '模型 B',
          requestCount: 5,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 500,
          cachedTokens: 0,
          implicitCacheHitTokens: 0,
          explicitCacheReadTokens: 0,
          explicitCacheCreateTokens: 0,
          costCents: 9,
          cost: 0.09
        }
      ],
      'tokens',
      7
    );
    expect(ranked[0]?.title).toBe('模型 B');
    expect(ranked[0]?.total).toBe(500);
  });

  it('picks ranking dimensions by scope', () => {
    const usage = {
      byTenant: [{ id: 't1', label: '租户甲', requestCount: 1 }],
      byUser: [{ id: 'u1', label: '成员甲', requestCount: 1 }],
      byModel: [{ id: 'm1', label: '模型甲', requestCount: 1 }]
    } as unknown as Parameters<typeof rankingSource>[0];

    expect(rankingSource(usage, 'platform').title).toBe('租户用量排名');
    expect(rankingSource(usage, 'tenant').title).toBe('成员用量排名');
  });

  it('counts active callers and agents from breakdowns', () => {
    const usage = {
      byUser: [
        { id: 'u1', label: '甲', requestCount: 2 },
        { id: 'u2', label: '乙', requestCount: 0 }
      ],
      byAgent: [
        { id: 'a1', label: '客服', requestCount: 3, totalTokens: 30 },
        { id: 'a2', label: '闲置', requestCount: 0, totalTokens: 0 }
      ]
    } as unknown as Parameters<typeof activeCallerCount>[0];

    expect(activeCallerCount(usage)).toBe(1);
    expect(agentActivityCount(usage)).toBe(1);
    expect(sumBreakdown(usage?.byAgent, 'tokens')).toBe(30);
  });

  it('ranks active users by call volume and skips idle callers', () => {
    const usage = {
      byUser: [
        { id: 'u1', label: '甲', requestCount: 2 },
        { id: 'u2', label: '乙', requestCount: 0 },
        { id: 'u3', label: '丙', requestCount: 9 }
      ]
    } as unknown as Parameters<typeof activeUserCallVolumeRanking>[0];

    const ranked = activeUserCallVolumeRanking(usage);
    expect(ranked.map((item) => item.title)).toEqual(['丙', '甲']);
    expect(ranked[0]?.display).toBe('9');
  });

  it('returns all ranked items when limit is disabled', () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      id: `u${index}`,
      label: `用户${index}`,
      requestCount: 10 - index,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreateTokens: 0,
      costCents: 0,
      cost: 0
    }));
    expect(rankBreakdown(items, 'requests', 0)).toHaveLength(10);
  });

  it('maps call volume to relative heat level and ratio', () => {
    expect(activityHeatLevel(0, 100)).toBe(0);
    expect(activityHeatLevel(25, 100)).toBe(1);
    expect(activityHeatLevel(50, 100)).toBe(2);
    expect(activityHeatLevel(75, 100)).toBe(3);
    expect(activityHeatLevel(100, 100)).toBe(4);
    expect(activityHeatRatio(40, 80)).toBe(0.5);
    expect(activityHeatRatio(120, 80)).toBe(1);
  });
});
