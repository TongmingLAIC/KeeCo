import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import type {
  ObservabilityCapacity,
  ObservabilityHealthScore,
  UsageBreakdown,
  UsageSummary,
  UsageTrendPoint
} from '@keeco/shared/api';
import { asYuan, formatTokens, formatYuan } from '@keeco/shared/domain';
import dayjs from 'dayjs';
import type { AnalysisRangeValue, AnalysisTrendInterval } from './analysisTimeRange';

export type AnalysisScope = 'platform' | 'tenant';
export type AnalysisTrendMetric = 'requests' | 'tokens' | 'cost';
export type TrendChartType = 'column' | 'area';
export type TrendChartMode = 'column' | 'area' | 'both';

export function resolveTrendChartMode(chartTypes: TrendChartType[]): TrendChartMode {
  const showColumn = chartTypes.includes('column');
  const showArea = chartTypes.includes('area');
  if (showColumn && showArea) return 'both';
  if (showArea) return 'area';
  return 'column';
}

export function rankingSource(usage: UsageSummary | undefined, scope: AnalysisScope) {
  if (scope === 'platform') {
    return {
      items: usage?.byTenant?.length ? usage.byTenant : (usage?.byModel ?? []),
      title: usage?.byTenant?.length ? '租户用量排名' : '模型用量排名'
    };
  }
  return {
    items: usage?.byUser?.length ? usage.byUser : (usage?.byModel ?? []),
    title: usage?.byUser?.length ? '成员用量排名' : '模型用量排名'
  };
}

export interface AnalysisPoint {
  x: string;
  y: number;
}

export interface AnalysisRankItem {
  id: string;
  title: string;
  total: number;
  display: string;
}

export function shortBucketLabel(bucket: string, interval: AnalysisTrendInterval = 'day'): string {
  const date = new Date(bucket);
  if (interval === 'hour') {
    return date.toLocaleTimeString(interfaceLocale(), {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  }
  if (interval === 'month') {
    return date.toLocaleDateString(interfaceLocale(), { year: 'numeric', month: '2-digit' });
  }
  return date.toLocaleDateString(interfaceLocale(), { month: '2-digit', day: '2-digit' });
}

/** Full bucket timeline for the selected range — keeps chart axes complete when data is sparse. */
export function enumerateTrendBuckets(
  range: AnalysisRangeValue,
  interval: AnalysisTrendInterval
): string[] {
  const [from, to] = range;
  let cursor = from.startOf(interval);
  const buckets: string[] = [];
  let guard = 0;
  while (cursor.valueOf() < to.valueOf() && guard < 400) {
    buckets.push(cursor.toISOString());
    cursor = cursor.add(1, interval);
    guard += 1;
  }
  if (buckets.length === 0) {
    buckets.push(from.startOf(interval).toISOString());
  }
  return buckets;
}

function bucketAlignKey(value: string, interval: AnalysisTrendInterval): number {
  return dayjs(value).startOf(interval).valueOf();
}

export function fillTrendPoints(
  trend: UsageTrendPoint[],
  range: AnalysisRangeValue,
  interval: AnalysisTrendInterval,
  valueOf: (point: UsageTrendPoint) => number
): AnalysisPoint[] {
  const values = new Map<number, number>();
  for (const point of trend) {
    const key = bucketAlignKey(point.bucket, interval);
    values.set(key, (values.get(key) ?? 0) + valueOf(point));
  }
  return enumerateTrendBuckets(range, interval).map((bucket) => ({
    x: shortBucketLabel(bucket, interval),
    y: values.get(bucketAlignKey(bucket, interval)) ?? 0
  }));
}

export function trendToPoints(
  trend: UsageTrendPoint[],
  metric: AnalysisTrendMetric,
  interval: AnalysisTrendInterval = 'day',
  range?: AnalysisRangeValue
): AnalysisPoint[] {
  if (!range) {
    return trend.map((point) => ({
      x: shortBucketLabel(point.bucket, interval),
      y: metricValue(point, metric)
    }));
  }
  return fillTrendPoints(trend, range, interval, (point) => metricValue(point, metric));
}

export function activeUserTrendPoints(
  trend: UsageTrendPoint[],
  interval: AnalysisTrendInterval = 'day',
  range?: AnalysisRangeValue
): AnalysisPoint[] {
  if (!range) {
    return trend.map((point) => ({
      x: shortBucketLabel(point.bucket, interval),
      y: point.activeUserCount ?? 0
    }));
  }
  return fillTrendPoints(trend, range, interval, (point) => point.activeUserCount ?? 0);
}

export function averagePointValues(points: AnalysisPoint[]): number {
  if (points.length === 0) return 0;
  return Math.round(points.reduce((acc, point) => acc + point.y, 0) / points.length);
}

export function averageActiveUsers(trend: UsageTrendPoint[]): number {
  if (trend.length === 0) return 0;
  const sum = trend.reduce((acc, point) => acc + (point.activeUserCount ?? 0), 0);
  return Math.round(sum / trend.length);
}

/** Keep a visible y domain even when every bucket is zero. */
export function sparklineYDomain(points: AnalysisPoint[]): [number, number] {
  const max = points.reduce((acc, point) => Math.max(acc, point.y), 0);
  return [0, Math.max(1, max)];
}

export function metricValue(
  point: Pick<UsageTrendPoint, 'requestCount' | 'totalTokens' | 'cost'>,
  metric: AnalysisTrendMetric
): number {
  switch (metric) {
    case 'cost':
      return asYuan(point.cost);
    case 'tokens':
      return point.totalTokens;
    case 'requests':
    default:
      return point.requestCount;
  }
}

export function formatMetricValue(value: number, metric: AnalysisTrendMetric): string {
  switch (metric) {
    case 'cost':
      return formatYuan(value);
    case 'tokens':
      return formatTokens(value);
    case 'requests':
    default:
      return value.toLocaleString(interfaceLocale());
  }
}

/** Compact Y-axis labels. Cost chart values are already yuan. */
export function formatAxisValue(value: number, metric: AnalysisTrendMetric): string {
  switch (metric) {
    case 'cost':
      return formatCompactYuanAxis(value);
    case 'tokens':
    case 'requests':
    default:
      return formatCompactCountAxis(value);
  }
}

function formatCompactYuanAxis(yuan: number): string {
  const value = asYuan(yuan);
  const absolute = Math.abs(value);
  if (absolute >= 10_000) return `￥${(value / 10_000).toFixed(1)}万`;
  if (absolute >= 1_000) return `￥${(value / 1_000).toFixed(1)}K`;
  return `￥${value.toLocaleString(interfaceLocale(), {
    minimumFractionDigits: absolute > 0 && absolute < 10 ? 2 : 0,
    maximumFractionDigits: absolute > 0 && absolute < 10 ? 2 : 0
  })}`;
}

function formatCompactCountAxis(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString(interfaceLocale());
}

export function formatBreakdownValue(item: UsageBreakdown, metric: AnalysisTrendMetric): string {
  return formatMetricValue(metricValue(item, metric), metric);
}

export function rankBreakdown(
  items: UsageBreakdown[] | undefined,
  metric: AnalysisTrendMetric,
  limit = 7
): AnalysisRankItem[] {
  const ranked = [...(items ?? [])]
    .map((item) => {
      const total = metricValue(item, metric);
      return {
        id: item.id,
        title: item.label || item.id,
        total,
        display: formatBreakdownValue(item, metric)
      };
    })
    .sort((a, b) => b.total - a.total);
  if (!Number.isFinite(limit) || limit <= 0) {
    return ranked;
  }
  return ranked.slice(0, limit);
}

/** Users with real calls, ranked by request volume for the active-users insight panel. */
export function activeUserCallVolumeRanking(usage?: UsageSummary): AnalysisRankItem[] {
  const callers = (usage?.byUser ?? []).filter((item) => item.requestCount > 0);
  return rankBreakdown(callers, 'requests', 0);
}

/** Relative heat bucket 0–4, aligned with usage calendar heat levels. */
export function activityHeatLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil((value / max) * 4)));
}

/** Share of cohort max, used for heat-bar width (0–1). */
export function activityHeatRatio(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.min(1, value / max);
}

export function pieFromBreakdown(
  items: UsageBreakdown[] | undefined,
  metric: AnalysisTrendMetric,
  limit = 8
): AnalysisPoint[] {
  return rankBreakdown(items, metric, limit).map((item) => ({
    x: item.title,
    y: item.total
  }));
}

export function dailyAverage(trend: UsageTrendPoint[], metric: AnalysisTrendMetric): number {
  if (trend.length === 0) return 0;
  const sum = trend.reduce((acc, point) => acc + metricValue(point, metric), 0);
  return Math.round(sum / trend.length);
}

export function successRate(trend: UsageTrendPoint[]): number | null {
  const success = trend.reduce((acc, point) => acc + point.successCount, 0);
  const requests = trend.reduce((acc, point) => acc + point.requestCount, 0);
  if (requests <= 0) return null;
  return Math.round((success / requests) * 1000) / 10;
}

export function meteringLabel(
  status: NonNullable<UsageSummary['meta']>['healthStatus'] | undefined
): string {
  if (!status) return '等待计量';
  const labels: Record<NonNullable<UsageSummary['meta']>['healthStatus'], string> = {
    healthy: '计量健康',
    degraded: '计量降级',
    recalculating: '计量重算中'
  };
  return labels[status];
}

export function healthProgress(health: ObservabilityHealthScore): number | null {
  if (!Number.isFinite(health.score) || health.label === 'unknown') return null;
  return Math.max(0, Math.min(100, health.score));
}

export function capacityFootnote(capacity: ObservabilityCapacity): string {
  return `运行 ${capacity.runningInstances} · 排队 ${capacity.queuedInstances} · 异常 ${capacity.unhealthyInstances}`;
}

/** Distinct users with real calls in the selected window (usage/trace backed, not account status). */
export function activeCallerCount(usage?: UsageSummary): number {
  return (usage?.byUser ?? []).filter((item) => item.requestCount > 0).length;
}

export function agentActivityCount(usage?: UsageSummary): number {
  return (usage?.byAgent ?? []).filter((item) => item.requestCount > 0).length;
}

export function sumBreakdown(
  items: UsageBreakdown[] | undefined,
  metric: AnalysisTrendMetric
): number {
  return (items ?? []).reduce((acc, item) => acc + metricValue(item, metric), 0);
}
