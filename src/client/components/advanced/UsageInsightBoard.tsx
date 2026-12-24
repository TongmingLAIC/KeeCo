import { LoadFailure } from '../basic/LoadFailure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { theme } from 'antd';
import { chartTypography } from './chartTypography';
import { formatCompactCost } from './compact-cost';
import { Button, Empty, Spin, Typography } from '@keeco/components/basic';
import { BarChart, LineChart } from 'echarts/charts';
import {
  AriaComponent,
  GraphicComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent
} from 'echarts/components';
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { Activity, Coins, Hexagon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import type {
  UsageBillingPeriod,
  UsageBreakdown,
  UsageQueryParams,
  UsageTotals,
  UsageTrendPoint
} from '../../shared/api';
import {
  CACHE_TOKEN_SERIES,
  EMPTY_CACHE_TOKEN_BUCKETS,
  formatCacheTokenCaption,
  resolveCacheTokenBuckets,
  sumCacheTokenBuckets
} from '../../shared/cacheTokens';
import {
  formatCost,
  formatCostByCurrency,
  formatMillisecondsAsSeconds,
  formatTokens
} from '../../shared/format';
import { resolveThemeStyleRoot } from '../../shared/themeDom';
import {
  UsageNaturalPeriodControl,
  drilldownUsageCallVolumePeriod,
  formatBillingPeriodRange,
  formatUsageCallVolumeBucket,
  usageCallVolumeDimension,
  type UsageCallVolumePeriod,
  type UsageCallVolumeRangeGranularity
} from './UsageCallVolumeChart';
import { UsageInsightExportButton, type UsageInsightExportPayload } from './UsageInsightExport';
import { useThemeRevision } from '../basic/useThemeRevision';
import './UsageInsightBoard.css';

const { Text } = Typography;

use([
  AriaComponent,
  BarChart,
  GraphicComponent,
  GridComponent,
  LegendComponent,
  LineChart,
  TooltipComponent,
  CanvasRenderer
]);

export type UsageInsightMetric = NonNullable<UsageQueryParams['metric']>;
export type UsageInsightSubjectScope = 'self' | 'member' | 'team' | 'tenant' | 'platform';
export type UsageInsightSubjectType =
  'user' | 'agent' | 'api_key' | 'model' | 'member' | 'team' | 'tenant' | 'platform';

export interface UsageInsightSubject {
  scope: UsageInsightSubjectScope;
  type: UsageInsightSubjectType;
  name: string;
  id?: string;
  path?: string[] | string;
  detail?: string;
}

export interface UsageInsightSummary extends UsageTotals {
  successCount?: number;
  failureCount?: number;
}

export interface UsageInsightBoardProps {
  subject: UsageInsightSubject;
  summary?: UsageInsightSummary;
  trend?: UsageTrendPoint[];
  activeMetric?: UsageInsightMetric;
  onMetricChange?: (metric: UsageInsightMetric) => void;
  period?: UsageCallVolumePeriod;
  billingPeriod?: UsageBillingPeriod;
  anchorDate?: Date;
  onPeriodChange?: (value: UsageCallVolumePeriod) => void;
  onAnchorDateChange?: (value: Date) => void;
  isLoading?: boolean;
  isDeferred?: boolean;
  error?: Error | string | null;
  onLoad?: () => void;
  onRetry?: () => void;
  deferredTitle?: string;
  deferredDescription?: string;
  chartType?: 'bar' | 'line';
  trendMode?: 'visible' | 'hidden';
  /**
   * 指标卡数字来源。
   * - `auto`：有可用趋势时按趋势聚合（默认，适合租户/个人洞察页）
   * - `summary`：始终用传入的 summary（适合团队/成员抽屉，趋势可能是更大范围）
   * - `trend`：强制按趋势聚合
   */
  metricsFrom?: 'auto' | 'summary' | 'trend';
  /**
   * 指标卡排布。
   * - `row`：一行三卡（默认，适合用量分析等大屏）
   * - `stacked`：Token 独占一行，费用与请求数并排（适合抽屉等窄屏）
   */
  metricLayout?: 'row' | 'stacked';
  detailAction?: ReactNode;
  teamBreakdown?: UsageBreakdown[];
  teamBreakdownTitle?: string;
  teamBreakdownLoading?: boolean;
  teamBreakdownError?: Error | string | null;
  teamBreakdownEmptyDescription?: string;
  onTeamBreakdownRetry?: () => void;
  memberBreakdown?: UsageBreakdown[];
  memberBreakdownTitle?: string;
  memberBreakdownLoading?: boolean;
  memberBreakdownError?: Error | string | null;
  memberBreakdownEmptyDescription?: string;
  onMemberBreakdownRetry?: () => void;
  breakdown?: UsageBreakdown[];
  breakdownTitle?: string;
  breakdownLoading?: boolean;
  breakdownError?: Error | string | null;
  breakdownEmptyDescription?: string;
  onBreakdownRetry?: () => void;
  onBreakdownItemClick?: (item: UsageBreakdown) => void;
  modelBreakdown?: UsageBreakdown[];
  modelBreakdownTitle?: string;
  modelBreakdownLoading?: boolean;
  modelBreakdownError?: Error | string | null;
  modelBreakdownEmptyDescription?: string;
  onModelBreakdownRetry?: () => void;
  onModelBreakdownItemClick?: (item: UsageBreakdown) => void;
  apiKeyBreakdown?: UsageBreakdown[];
  apiKeyBreakdownTitle?: string;
  apiKeyBreakdownLoading?: boolean;
  apiKeyBreakdownError?: Error | string | null;
  apiKeyBreakdownEmptyDescription?: string;
  onApiKeyBreakdownRetry?: () => void;
  fetchExportInsight?: (
    period: UsageCallVolumePeriod,
    anchorDate: Date
  ) => Promise<UsageInsightExportPayload>;
  className?: string;
  height?: number;
}

export const USAGE_INSIGHT_METRICS: Array<{
  value: UsageInsightMetric;
  label: string;
}> = [
  {
    value: 'tokens',
    get label() {
      return interfaceCopy('Token 用量');
    }
  },
  {
    value: 'cost',
    get label() {
      return interfaceCopy('费用');
    }
  },
  {
    value: 'requests',
    get label() {
      return interfaceCopy('请求数');
    }
  }
];

const EMPTY_USAGE_SUMMARY: UsageInsightSummary = {
  requestCount: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  ...EMPTY_CACHE_TOKEN_BUCKETS,
  costCents: 0
};

export function UsageInsightBoard({
  subject,
  summary = EMPTY_USAGE_SUMMARY,
  trend,
  activeMetric,
  onMetricChange,
  period,
  billingPeriod,
  anchorDate,
  onPeriodChange,
  onAnchorDateChange,
  isLoading = false,
  isDeferred = false,
  error,
  onLoad,
  onRetry,
  deferredTitle = '查看趋势',
  deferredDescription = '选择后展示当前时间范围内的用量变化。',
  chartType = 'bar',
  trendMode = 'visible',
  metricsFrom = 'auto',
  metricLayout = 'row',
  detailAction,
  teamBreakdown,
  teamBreakdownTitle = '团队用量分布',
  teamBreakdownLoading = false,
  teamBreakdownError,
  teamBreakdownEmptyDescription = '暂无团队维度聚合数据',
  onTeamBreakdownRetry,
  memberBreakdown,
  memberBreakdownTitle = '成员用量分布',
  memberBreakdownLoading = false,
  memberBreakdownError,
  memberBreakdownEmptyDescription = '暂无成员维度聚合数据',
  onMemberBreakdownRetry,
  breakdown,
  breakdownTitle = '调用分布',
  breakdownLoading = false,
  breakdownError,
  breakdownEmptyDescription = '暂无用量数据',
  onBreakdownRetry,
  onBreakdownItemClick,
  modelBreakdown,
  modelBreakdownTitle = '模型调用量',
  modelBreakdownLoading = false,
  modelBreakdownError,
  modelBreakdownEmptyDescription = '暂无模型调用数据',
  onModelBreakdownRetry,
  onModelBreakdownItemClick,
  apiKeyBreakdown,
  apiKeyBreakdownTitle = 'API Key 用量',
  apiKeyBreakdownLoading = false,
  apiKeyBreakdownError,
  apiKeyBreakdownEmptyDescription = '暂无 API Key 调用数据',
  onApiKeyBreakdownRetry,
  fetchExportInsight,
  className,
  height = 292
}: UsageInsightBoardProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const themeRevision = useThemeRevision();
  const [internalMetric, setInternalMetric] = useState<UsageInsightMetric>('tokens');
  const [internalPeriod, setInternalPeriod] = useState<UsageCallVolumePeriod>('month');
  const [internalAnchorDate, setInternalAnchorDate] = useState<Date>(() => new Date());
  const resolvedMetric = activeMetric ?? internalMetric;
  const resolvedPeriod = period ?? internalPeriod;
  const resolvedAnchorDate = anchorDate ?? internalAnchorDate;
  const trendItems = trend ?? [];
  const showTrend = trendMode !== 'hidden';
  const dimension = usageCallVolumeDimension(resolvedPeriod);
  const isDrilldownEnabled = resolvedPeriod !== 'day';
  const controlledSummary = useMemo(() => {
    const useTrend =
      metricsFrom === 'trend' ||
      (metricsFrom === 'auto' && showTrend && trend !== undefined && !isDeferred && !error);
    // 有趋势数据时，三项指标按当前日期范围聚合，避免与无关的月度汇总混用。
    if (useTrend) {
      return aggregateTrendSummary(trendItems);
    }
    return summary;
  }, [error, isDeferred, metricsFrom, showTrend, summary, trend, trendItems]);
  const metricCards = useMemo(
    () => buildMetricCards(controlledSummary, subject.scope),
    [controlledSummary, subject.scope]
  );
  const activeMetricCard =
    metricCards.find((metric) => metric.value === resolvedMetric) ?? metricCards[0];
  const hasTeamBreakdownPanel =
    Boolean(teamBreakdown) ||
    teamBreakdownLoading ||
    Boolean(teamBreakdownError) ||
    Boolean(onTeamBreakdownRetry);
  const hasMemberBreakdownPanel =
    Boolean(memberBreakdown) ||
    memberBreakdownLoading ||
    Boolean(memberBreakdownError) ||
    Boolean(onMemberBreakdownRetry);
  const hasBreakdownPanel =
    Boolean(breakdown) || breakdownLoading || Boolean(breakdownError) || Boolean(onBreakdownRetry);
  const hasModelBreakdownPanel =
    Boolean(modelBreakdown) ||
    modelBreakdownLoading ||
    Boolean(modelBreakdownError) ||
    Boolean(onModelBreakdownRetry);
  const hasApiKeyBreakdownPanel =
    Boolean(apiKeyBreakdown) ||
    apiKeyBreakdownLoading ||
    Boolean(apiKeyBreakdownError) ||
    Boolean(onApiKeyBreakdownRetry);
  const hasSecondaryPanel =
    hasTeamBreakdownPanel ||
    hasMemberBreakdownPanel ||
    hasBreakdownPanel ||
    hasModelBreakdownPanel ||
    hasApiKeyBreakdownPanel;
  const handleMetricChange = useCallback(
    (metric: UsageInsightMetric) => {
      if (!activeMetric) setInternalMetric(metric);
      onMetricChange?.(metric);
    },
    [activeMetric, onMetricChange]
  );
  const handlePeriodChange = useCallback(
    (value: UsageCallVolumePeriod) => {
      if (!period) setInternalPeriod(value);
      onPeriodChange?.(value);
    },
    [onPeriodChange, period]
  );
  const handleAnchorDateChange = useCallback(
    (value: Date) => {
      if (!anchorDate) setInternalAnchorDate(value);
      onAnchorDateChange?.(value);
    },
    [anchorDate, onAnchorDateChange]
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const palette = insightChartPalette();
    const categories = trendItems.map((point) =>
      formatUsageCallVolumeBucket(point.bucket, dimension)
    );
    const isTokenMetric = resolvedMetric === 'tokens';
    const isRequestMetric = resolvedMetric === 'requests';
    const isStackedMetric = isTokenMetric || isRequestMetric;
    const isBar = chartType === 'bar';

    return {
      aria: {
        enabled: true,
        label: {
          description: isTokenMetric
            ? `${subject.name}Token 用量趋势图，按输入、输出、隐式缓存命中、显式缓存读取和显式缓存创建展示。`
            : isRequestMetric
              ? `${subject.name}请求数趋势图，按成功和失败展示。`
              : `${subject.name}${activeMetricCard.label}趋势图。`
        }
      },
      color: isTokenMetric
        ? [
            palette.tokenInput,
            palette.tokenOutput,
            ...CACHE_TOKEN_SERIES.map((series) => series.color)
          ]
        : isRequestMetric
          ? [palette.requestFailure, palette.requestSuccess]
          : [metricColor(palette, resolvedMetric)],
      legend: isTokenMetric
        ? {
            top: 2,
            right: 24,
            itemWidth: 10,
            itemHeight: 10,
            itemGap: 10,
            icon: 'roundRect',
            textStyle: { color: palette.muted, fontSize: 12 },
            data: ['输入', '输出', ...CACHE_TOKEN_SERIES.map((series) => series.label)]
          }
        : isRequestMetric
          ? {
              top: 2,
              right: 72,
              itemWidth: 10,
              itemHeight: 10,
              itemGap: 14,
              icon: 'roundRect',
              textStyle: { color: palette.muted, fontSize: 12 },
              data: ['成功', '失败']
            }
          : undefined,
      grid: {
        left: 52,
        right: 24,
        top: isStackedMetric ? 40 : 20,
        bottom: 36
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: isBar ? 'shadow' : 'line' },
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const point = trendItems[index];
          if (!point) return '';
          return tooltipMarkup(
            formatUsageCallVolumeBucket(point.bucket, dimension),
            buildTrendTooltipRows(point, resolvedMetric)
          );
        }
      },
      xAxis: {
        type: 'category',
        data: categories,
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.muted, fontSize: 11, hideOverlap: true }
      },
      yAxis: {
        type: 'value',
        axisLabel: {
          color: palette.muted,
          formatter: (value: number) => formatAxisValue(value, resolvedMetric)
        },
        splitLine: { lineStyle: { color: palette.split } }
      },
      series: isTokenMetric
        ? [
            {
              name: '输入',
              type: chartType,
              stack: isBar ? 'tokens' : undefined,
              smooth: !isBar,
              symbolSize: isBar ? 0 : 5,
              barMaxWidth: 28,
              areaStyle: isBar ? undefined : { opacity: 0.08 },
              lineStyle: isBar ? undefined : { width: 2 },
              itemStyle: isBar ? { borderRadius: [0, 0, 0, 0] } : undefined,
              data: trendItems.map((point) => point.promptTokens)
            },
            {
              name: '输出',
              type: chartType,
              stack: isBar ? 'tokens' : undefined,
              smooth: !isBar,
              symbolSize: isBar ? 0 : 5,
              barMaxWidth: 28,
              areaStyle: isBar ? undefined : { opacity: 0.08 },
              lineStyle: isBar ? undefined : { width: 2 },
              itemStyle: isBar ? { borderRadius: [0, 0, 0, 0] } : undefined,
              data: trendItems.map((point) => point.completionTokens)
            },
            ...CACHE_TOKEN_SERIES.map((series, index) => ({
              name: series.label,
              type: chartType,
              stack: isBar ? 'tokens' : undefined,
              smooth: !isBar,
              symbolSize: isBar ? 0 : 5,
              barMaxWidth: 28,
              areaStyle: isBar ? undefined : { opacity: 0.1 },
              lineStyle: isBar ? undefined : { width: 2, color: series.color },
              itemStyle: isBar
                ? {
                    color: series.color,
                    borderRadius:
                      index === CACHE_TOKEN_SERIES.length - 1
                        ? ([6, 6, 0, 0] as const)
                        : ([0, 0, 0, 0] as const)
                  }
                : { color: series.color },
              data: trendItems.map((point) => resolveCacheTokenBuckets(point)[series.key])
            }))
          ]
        : isRequestMetric
          ? [
              {
                name: '失败',
                type: chartType,
                stack: isBar ? 'requests' : undefined,
                smooth: !isBar,
                symbolSize: isBar ? 0 : 5,
                barMaxWidth: 28,
                areaStyle: isBar ? undefined : { opacity: 0.1 },
                lineStyle: isBar ? undefined : { width: 2 },
                itemStyle: isBar ? { borderRadius: [0, 0, 0, 0] } : undefined,
                data: trendItems.map((point) => point.failureCount)
              },
              {
                name: '成功',
                type: chartType,
                stack: isBar ? 'requests' : undefined,
                smooth: !isBar,
                symbolSize: isBar ? 0 : 5,
                barMaxWidth: 28,
                areaStyle: isBar ? undefined : { opacity: 0.08 },
                lineStyle: isBar ? undefined : { width: 2 },
                itemStyle: isBar ? { borderRadius: [6, 6, 0, 0] } : undefined,
                data: trendItems.map((point) => point.successCount)
              }
            ]
          : [
              {
                name: activeMetricCard.label,
                type: chartType,
                smooth: !isBar,
                symbolSize: isBar ? 0 : 6,
                barMaxWidth: 30,
                lineStyle: isBar ? undefined : { width: 2 },
                areaStyle: isBar ? undefined : { opacity: 0.08 },
                itemStyle: isBar ? { borderRadius: [6, 6, 0, 0] } : undefined,
                data: trendItems.map((point) => metricValue(point, resolvedMetric))
              }
            ]
    };
  }, [
    activeMetricCard.label,
    chartType,
    dimension,
    resolvedMetric,
    subject.name,
    themeRevision,
    trendItems
  ]);

  const hasTrendData = trendItems.some((point) => {
    if (resolvedMetric === 'tokens') {
      const cache = resolveCacheTokenBuckets(point);
      return point.promptTokens > 0 || point.completionTokens > 0 || cache.cachedTokens > 0;
    }
    if (resolvedMetric === 'requests') {
      return point.successCount > 0 || point.failureCount > 0 || point.requestCount > 0;
    }
    return metricValue(point, resolvedMetric) > 0;
  });
  const handleTrendPointClick = useCallback(
    (point: UsageTrendPoint) => {
      const next = drilldownUsageCallVolumePeriod(resolvedPeriod, point.bucket);
      if (!next) return;
      handlePeriodChange(next.period);
      handleAnchorDateChange(next.anchorDate);
    },
    [handleAnchorDateChange, handlePeriodChange, resolvedPeriod]
  );

  return (
    <section
      aria-label={interfaceCopy('{{v0}}用量洞察', { v0: subject.name })}
      className={`usage-insight-board usage-insight-metric-layout-${metricLayout}${
        className ? ` ${className}` : ''
      }`}
      style={{ '--usage-insight-chart-height': `${height}px` } as CSSProperties}
    >
      {showTrend ? (
        <div className="usage-insight-trend-toolbar">
          <div className="usage-insight-period-control">
            <div className="usage-insight-period-control-main">
              <UsageNaturalPeriodControl
                anchorDate={resolvedAnchorDate}
                billingPeriod={billingPeriod}
                className="usage-insight-natural-period-control"
                heatMetric={resolvedMetric}
                heatTrend={trendItems}
                period={resolvedPeriod}
                variant="toolbar"
                onAnchorDateChange={handleAnchorDateChange}
                onPeriodChange={handlePeriodChange}
              />
            </div>
          </div>
          <div className="usage-insight-toolbar-actions">
            <UsageInsightExportButton
              anchorDate={resolvedAnchorDate}
              billingPeriod={billingPeriod}
              apiKeyBreakdown={apiKeyBreakdown}
              apiKeyBreakdownTitle={apiKeyBreakdownTitle}
              breakdown={breakdown}
              breakdownTitle={breakdownTitle}
              fetchInsight={fetchExportInsight}
              insightLoading={isLoading}
              modelBreakdown={modelBreakdown}
              modelBreakdownTitle={modelBreakdownTitle}
              period={resolvedPeriod}
              subject={subject}
              summary={controlledSummary}
              trend={trendItems}
            />
            {detailAction ? (
              <div className="usage-insight-detail-action">{detailAction}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="usage-insight-metric-grid" aria-label={interfaceCopy('用量指标')}>
        {metricCards.map((metric) => {
          const Icon = metric.icon;
          return (
            <button
              aria-pressed={metric.value === resolvedMetric}
              className={`usage-insight-metric-card usage-insight-metric-card-${metric.value}${
                metric.value === resolvedMetric ? ' usage-insight-metric-card-active' : ''
              }${isLoading && showTrend && !error ? ' usage-insight-metric-card-loading' : ''}`}
              key={metric.value}
              onClick={() => handleMetricChange(metric.value)}
              type="button"
            >
              <div className="usage-insight-metric-header">
                <span
                  className={`usage-insight-metric-icon usage-insight-metric-icon-${metric.value}`}
                >
                  <Icon aria-hidden size={18} strokeWidth={2.1} />
                </span>
                <span className="usage-insight-metric-label">{metric.label}</span>
              </div>
              <strong className="usage-insight-metric-value">{metric.valueText}</strong>
              {metric.breakdown ? (
                metric.breakdown.variant === 'token' ? (
                  <TokenMetricBreakdown items={metric.breakdown.items} />
                ) : (
                  <div
                    className={`usage-insight-metric-breakdown usage-insight-metric-breakdown-${metric.breakdown.variant}`}
                  >
                    {metric.breakdown.items.map((item) => (
                      <span
                        className={`usage-insight-metric-breakdown-item${
                          item.tone ? ` usage-insight-metric-breakdown-${item.tone}` : ''
                        }`}
                        key={`${metric.value}-${item.label}`}
                      >
                        <em>{item.label}</em>
                        <b>{item.value}</b>
                      </span>
                    ))}
                  </div>
                )
              ) : (
                <small className="usage-insight-metric-detail">{metric.detail}</small>
              )}
            </button>
          );
        })}
      </div>

      {showTrend || hasSecondaryPanel ? (
        <div
          className={`usage-insight-analysis-grid${
            hasSecondaryPanel ? ' usage-insight-analysis-grid-with-breakdown' : ''
          }${!showTrend ? ' usage-insight-analysis-grid-breakdown-only' : ''}`}
        >
          {showTrend ? (
            <section className="usage-insight-trend-panel" aria-label={interfaceCopy('用量趋势')}>
              <div className="usage-insight-trend-heading">
                <h3>
                  {activeMetricCard.label}
                  {interfaceCopy('趋势')}
                  <span>
                    （
                    {formatInsightPeriodCaption(resolvedPeriod, resolvedAnchorDate, billingPeriod)}
                    ）
                  </span>
                </h3>
              </div>
              {isDeferred ? (
                <div className="usage-insight-chart-state usage-insight-chart-state-deferred">
                  <strong>{deferredTitle}</strong>
                  <Text type="secondary">{deferredDescription}</Text>
                  {onLoad ? (
                    <Button color="primary" size="small" onClick={onLoad}>
                      {interfaceCopy('查看趋势')}
                    </Button>
                  ) : null}
                </div>
              ) : isLoading ? (
                <div className="usage-insight-chart-state">
                  <Spin size="small" />
                  <strong>{interfaceCopy('正在加载用量趋势')}</strong>
                </div>
              ) : error ? (
                <LoadFailure
                  title={interfaceCopy('用量趋势加载失败')}
                  description={normalizeInsightError(error)}
                  onRetry={onRetry}
                />
              ) : !hasTrendData ? (
                <div className="usage-insight-chart-state is-empty">
                  <Empty
                    description={
                      <Text type="secondary" className="usage-insight-empty-text">
                        {interfaceCopy('暂无')}
                        {activeMetricCard.label}
                        {interfaceCopy('趋势')}
                      </Text>
                    }
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                  />
                </div>
              ) : hasCanvas2DContext() ? (
                <UsageInsightEChart
                  ariaLabel={`${subject.name}${activeMetricCard.label}趋势图`}
                  option={option}
                  trend={trendItems}
                  onPointClick={isDrilldownEnabled ? handleTrendPointClick : undefined}
                />
              ) : (
                <UsageInsightFallback
                  ariaLabel={`${subject.name}${activeMetricCard.label}趋势图`}
                  metric={resolvedMetric}
                  rangeGranularity={dimension}
                  trend={trendItems}
                  onPointClick={isDrilldownEnabled ? handleTrendPointClick : undefined}
                />
              )}
            </section>
          ) : null}

          {hasSecondaryPanel ? (
            <div className="usage-insight-secondary-grid">
              {hasTeamBreakdownPanel ? (
                <section className="usage-insight-breakdown-panel" aria-label={teamBreakdownTitle}>
                  <div className="usage-insight-breakdown-heading">
                    <h3>{teamBreakdownTitle}</h3>
                    <span>{activeMetricCard.label}</span>
                  </div>
                  <UsageInsightBreakdown
                    ariaLabel={`${subject.name}${activeMetricCard.label}${teamBreakdownTitle}`}
                    emptyDescription={teamBreakdownEmptyDescription}
                    error={teamBreakdownError ?? null}
                    isLoading={teamBreakdownLoading}
                    items={teamBreakdown ?? []}
                    labelFallback="未知团队"
                    metric={resolvedMetric}
                    onRetry={onTeamBreakdownRetry}
                  />
                </section>
              ) : null}

              {hasMemberBreakdownPanel ? (
                <section
                  className="usage-insight-breakdown-panel"
                  aria-label={memberBreakdownTitle}
                >
                  <div className="usage-insight-breakdown-heading">
                    <h3>{memberBreakdownTitle}</h3>
                    <span>{activeMetricCard.label}</span>
                  </div>
                  <UsageInsightBreakdown
                    ariaLabel={`${subject.name}${activeMetricCard.label}${memberBreakdownTitle}`}
                    emptyDescription={memberBreakdownEmptyDescription}
                    error={memberBreakdownError ?? null}
                    isLoading={memberBreakdownLoading}
                    items={memberBreakdown ?? []}
                    labelFallback="未知成员"
                    metric={resolvedMetric}
                    onRetry={onMemberBreakdownRetry}
                  />
                </section>
              ) : null}

              {hasBreakdownPanel ? (
                <section className="usage-insight-breakdown-panel" aria-label={breakdownTitle}>
                  <div className="usage-insight-breakdown-heading">
                    <h3>{breakdownTitle}</h3>
                    <span>{activeMetricCard.label}</span>
                  </div>
                  <UsageInsightBreakdown
                    ariaLabel={`${subject.name}${activeMetricCard.label}${breakdownTitle}`}
                    emptyDescription={breakdownEmptyDescription}
                    error={breakdownError ?? null}
                    isLoading={breakdownLoading}
                    items={breakdown ?? []}
                    metric={resolvedMetric}
                    onItemClick={onBreakdownItemClick}
                    onRetry={onBreakdownRetry}
                  />
                </section>
              ) : null}

              {hasModelBreakdownPanel ? (
                <section className="usage-insight-breakdown-panel" aria-label={modelBreakdownTitle}>
                  <div className="usage-insight-breakdown-heading">
                    <h3>{modelBreakdownTitle}</h3>
                    <span>{activeMetricCard.label}</span>
                  </div>
                  <UsageInsightBreakdown
                    ariaLabel={`${subject.name}${activeMetricCard.label}${modelBreakdownTitle}`}
                    emptyDescription={modelBreakdownEmptyDescription}
                    error={modelBreakdownError ?? null}
                    isLoading={modelBreakdownLoading}
                    items={modelBreakdown ?? []}
                    labelFallback="未知模型"
                    metric={resolvedMetric}
                    onItemClick={onModelBreakdownItemClick}
                    onRetry={onModelBreakdownRetry}
                  />
                </section>
              ) : null}

              {hasApiKeyBreakdownPanel ? (
                <section
                  className="usage-insight-breakdown-panel"
                  aria-label={apiKeyBreakdownTitle}
                >
                  <div className="usage-insight-breakdown-heading">
                    <h3>{apiKeyBreakdownTitle}</h3>
                    <span>{activeMetricCard.label}</span>
                  </div>
                  <UsageInsightBreakdown
                    ariaLabel={`${subject.name}${activeMetricCard.label}${apiKeyBreakdownTitle}`}
                    emptyDescription={apiKeyBreakdownEmptyDescription}
                    error={apiKeyBreakdownError ?? null}
                    isLoading={apiKeyBreakdownLoading}
                    items={apiKeyBreakdown ?? []}
                    labelFallback="未知 API Key"
                    metric={resolvedMetric}
                    onRetry={onApiKeyBreakdownRetry}
                  />
                </section>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

type UsageInsightMetricBreakdownItem = {
  label: string;
  value: string;
  tone?: 'success' | 'danger';
  nestUnder?: string;
};

type UsageInsightMetricCardModel = {
  value: UsageInsightMetric;
  label: string;
  valueText: string;
  icon: typeof Hexagon;
  detail?: string;
  breakdown?: {
    variant: 'inline' | 'split' | 'token';
    items: UsageInsightMetricBreakdownItem[];
  };
};

function buildMetricCards(
  summary: UsageInsightSummary,
  scope: UsageInsightSubjectScope
): UsageInsightMetricCardModel[] {
  const scopeLabel = formatUsageScope(scope);
  const hasRequestOutcome =
    typeof summary.successCount === 'number' || typeof summary.failureCount === 'number';
  const cache = resolveCacheTokenBuckets(summary);

  return [
    {
      value: 'tokens',
      label: interfaceCopy('Token 用量'),
      valueText: formatTokens(summary.totalTokens),
      icon: Hexagon,
      breakdown: {
        variant: 'token',
        items: buildTokenBreakdownColumns(summary, cache)
      }
    },
    {
      value: 'cost',
      label: interfaceCopy('费用'),
      valueText: formatCostByCurrency(summary.costByCurrency, summary.costCents),
      icon: Coins,
      detail: `按${scopeLabel}调用估算`
    },
    {
      value: 'requests',
      label: interfaceCopy('请求数'),
      valueText: formatRequestCount(summary.requestCount),
      icon: Activity,
      detail: hasRequestOutcome ? undefined : `按${scopeLabel}累计`,
      breakdown: hasRequestOutcome
        ? {
            variant: 'split',
            items: [
              {
                label: interfaceCopy('成功'),
                value: formatRequestCount(summary.successCount ?? 0),
                tone: 'success'
              },
              {
                label: interfaceCopy('失败'),
                value: formatRequestCount(summary.failureCount ?? 0),
                tone: 'danger'
              }
            ]
          }
        : undefined
    }
  ];
}

/** 输入/输出始终展示；缓存分桶仅在有值时展示。 */
function buildTokenBreakdownColumns(
  summary: UsageInsightSummary,
  cache: ReturnType<typeof resolveCacheTokenBuckets>
): UsageInsightMetricBreakdownItem[] {
  const items: UsageInsightMetricBreakdownItem[] = [
    { label: interfaceCopy('输入'), value: formatTokens(summary.promptTokens) }
  ];
  if (cache.explicitCacheReadTokens > 0) {
    items.push({
      label: interfaceCopy('显式缓存读取'),
      value: formatTokens(cache.explicitCacheReadTokens),
      nestUnder: '输入'
    });
  }
  items.push({ label: interfaceCopy('输出'), value: formatTokens(summary.completionTokens) });
  if (cache.explicitCacheCreateTokens > 0) {
    items.push({
      label: interfaceCopy('显式缓存创建'),
      value: formatTokens(cache.explicitCacheCreateTokens),
      nestUnder: '输出'
    });
  }
  if (cache.implicitCacheHitTokens > 0) {
    items.push({
      label: interfaceCopy('隐式缓存命中'),
      value: formatTokens(cache.implicitCacheHitTokens)
    });
  }
  return items;
}

function TokenMetricBreakdown({ items }: { items: UsageInsightMetricBreakdownItem[] }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const columns = groupTokenBreakdownColumns(items);
  return (
    <div
      className="usage-insight-metric-breakdown usage-insight-metric-breakdown-token"
      style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))` }}
    >
      {columns.map((column) => (
        <div className="usage-insight-token-column" key={column.primary.label}>
          <span className="usage-insight-token-primary">
            <em>{column.primary.label}</em>
            <b>{column.primary.value}</b>
          </span>
          {column.nested.map((item) => (
            <span
              className="usage-insight-token-nested"
              key={`${column.primary.label}-${item.label}`}
            >
              <em>{item.label}</em>
              <b>{item.value}</b>
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

function groupTokenBreakdownColumns(items: UsageInsightMetricBreakdownItem[]) {
  const columns: Array<{
    primary: UsageInsightMetricBreakdownItem;
    nested: UsageInsightMetricBreakdownItem[];
  }> = [];
  for (const item of items) {
    if (item.nestUnder) {
      const parent = columns.find((column) => column.primary.label === item.nestUnder);
      if (parent) {
        parent.nested.push(item);
        continue;
      }
    }
    columns.push({ primary: item, nested: [] });
  }
  return columns;
}

function aggregateTrendSummary(trend: UsageTrendPoint[]): UsageInsightSummary {
  return trend.reduce<UsageInsightSummary>(
    (summary, point) => {
      const cache = sumCacheTokenBuckets(summary, point);
      return {
        requestCount: summary.requestCount + point.requestCount,
        promptTokens: summary.promptTokens + point.promptTokens,
        completionTokens: summary.completionTokens + point.completionTokens,
        totalTokens: summary.totalTokens + point.totalTokens,
        ...cache,
        costCents: summary.costCents + point.costCents,
        successCount: (summary.successCount ?? 0) + point.successCount,
        failureCount: (summary.failureCount ?? 0) + point.failureCount
      };
    },
    {
      requestCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      ...EMPTY_CACHE_TOKEN_BUCKETS,
      costCents: 0,
      successCount: 0,
      failureCount: 0
    }
  );
}

function formatUsageScope(scope: UsageInsightSubjectScope) {
  if (scope === 'self') return '本账号';
  if (scope === 'member') return '成员范围';
  if (scope === 'team') return '团队范围';
  if (scope === 'tenant') return '租户范围';
  return '全局范围';
}

function formatInsightPeriodCaption(
  period: UsageCallVolumePeriod,
  anchorDate: Date,
  billingPeriod?: UsageBillingPeriod
) {
  const date = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
  if (period === 'billing') return `最近结算周期 · ${formatBillingPeriodRange(billingPeriod)}`;
  if (period === 'day') {
    return `自然日 · ${date.getMonth() + 1}-${date.getDate()}`;
  }
  if (period === 'week') {
    const weekStart = startOfLocalWeekForCaption(date);
    const weekEnd = addDaysForCaption(weekStart, 6);
    return `自然周 · ${weekStart.getMonth() + 1}-${weekStart.getDate()} - ${
      weekEnd.getMonth() + 1
    }-${weekEnd.getDate()}`;
  }
  if (period === 'year') return `自然年 · ${date.getFullYear()}`;
  return `自然月 · ${date.getFullYear()}-${date.getMonth() + 1}`;
}

function startOfLocalWeekForCaption(date: Date) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = next.getDay();
  const offset = day === 0 ? -6 : 1 - day;
  next.setDate(next.getDate() + offset);
  return next;
}

function addDaysForCaption(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function UsageInsightEChart({
  ariaLabel,
  option,
  trend,
  onPointClick,
  onDataIndexClick
}: {
  ariaLabel: string;
  option: EChartsCoreOption;
  trend: UsageTrendPoint[];
  onPointClick?: (point: UsageTrendPoint) => void;
  onDataIndexClick?: (index: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { token } = theme.useToken();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    if (!hasCanvas2DContext()) return undefined;

    const chart = init(container, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(chartTypography(option, token.fontSize, token.fontFamily), true);
  }, [option, token.fontSize, token.fontFamily]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || (!onPointClick && !onDataIndexClick)) return undefined;

    const handleClick = (params: { dataIndex?: unknown }) => {
      const index = Number(params.dataIndex);
      if (!Number.isInteger(index)) return;
      onDataIndexClick?.(index);
      const point = trend[index];
      if (point) onPointClick?.(point);
    };

    chart.on('click', handleClick);
    return () => {
      chart.off('click', handleClick);
    };
  }, [onDataIndexClick, onPointClick, trend]);

  return (
    <div
      aria-label={ariaLabel}
      className={`usage-insight-chart-canvas${
        onPointClick || onDataIndexClick ? ' usage-insight-chart-canvas-clickable' : ''
      }`}
      ref={containerRef}
      role="img"
    />
  );
}

function UsageInsightFallback({
  ariaLabel,
  metric,
  rangeGranularity,
  trend,
  onPointClick
}: {
  ariaLabel: string;
  metric: UsageInsightMetric;
  rangeGranularity: UsageCallVolumeRangeGranularity;
  trend: UsageTrendPoint[];
  onPointClick?: (point: UsageTrendPoint) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const isInteractive = Boolean(onPointClick);

  return (
    <div
      aria-label={ariaLabel}
      className="usage-insight-chart-fallback"
      role={isInteractive ? 'group' : 'img'}
    >
      {trend.map((point) => {
        const content = (
          <>
            <Text strong>{formatUsageCallVolumeBucket(point.bucket, rangeGranularity)}</Text>
            <Text>{formatMetricValue(point, metric)}</Text>
            <Text type="secondary">
              {metric === 'tokens'
                ? interfaceCopy('输入 {{v0}} / 输出 {{v1}} / {{v2}}', {
                    v0: formatTokens(point.promptTokens),
                    v1: formatTokens(point.completionTokens),
                    v2: formatCacheTokenCaption(point, formatTokens)
                  })
                : metric === 'requests'
                  ? interfaceCopy('成功 {{v0}} / 失败 {{v1}}', {
                      v0: formatRequestCount(point.successCount),
                      v1: formatRequestCount(point.failureCount)
                    })
                  : formatCost(point.costCents)}
            </Text>
          </>
        );

        if (isInteractive) {
          return (
            <button
              className="usage-insight-chart-fallback-row usage-insight-chart-fallback-row-clickable"
              key={point.bucket}
              onClick={() => onPointClick?.(point)}
              type="button"
            >
              {content}
            </button>
          );
        }

        return (
          <div className="usage-insight-chart-fallback-row" key={point.bucket}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

function UsageInsightBreakdown({
  ariaLabel,
  emptyDescription,
  error,
  isLoading,
  items,
  labelFallback = '未知对象',
  metric,
  onItemClick,
  onRetry
}: {
  ariaLabel: string;
  emptyDescription: string;
  error?: Error | string | null;
  isLoading: boolean;
  items?: UsageBreakdown[] | null;
  labelFallback?: string;
  metric: UsageInsightMetric;
  onItemClick?: (item: UsageBreakdown) => void;
  onRetry?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const themeRevision = useThemeRevision();
  const metricLabel = usageInsightMetricLabel(metric);
  const safeItems = items ?? [];
  const chartItems = useMemo(
    () =>
      safeItems
        .filter((item) => breakdownMetricValue(item, metric) > 0)
        .slice()
        .sort((a, b) => breakdownMetricValue(b, metric) - breakdownMetricValue(a, metric))
        .slice(0, 6),
    [safeItems, metric]
  );
  const chartLabels = useMemo(
    () => chartItems.map((item) => formatUsageBreakdownLabel(item.label, item.id, labelFallback)),
    [chartItems, labelFallback]
  );
  const option = useMemo<EChartsCoreOption>(() => {
    const palette = insightChartPalette();
    const values = chartItems.map((item) => breakdownMetricValue(item, metric));
    return {
      aria: {
        enabled: true,
        label: { description: `${ariaLabel}。` }
      },
      color: [metricColor(palette, metric)],
      grid: { left: 10, right: 54, top: 8, bottom: 20, containLabel: true },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const item = chartItems[index];
          if (!item) return '';
          return tooltipMarkup(
            chartLabels[index] ?? formatUsageBreakdownLabel(item.label, item.id, labelFallback),
            [...buildBreakdownTooltipRows(item, metric)]
          );
        }
      },
      xAxis: {
        type: 'value',
        splitNumber: 3,
        axisLabel: {
          color: palette.muted,
          hideOverlap: true,
          margin: 8,
          formatter: (value: number) => formatBreakdownAxisValue(value, metric)
        },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: palette.split } }
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: chartLabels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.heading,
          fontSize: 12,
          overflow: 'truncate',
          width: 112
        }
      },
      series: [
        {
          name: metricLabel,
          type: 'bar',
          barWidth: 14,
          itemStyle: { borderRadius: [0, 7, 7, 0] },
          label: {
            show: true,
            position: 'right',
            color: palette.heading,
            fontSize: 12,
            formatter: ({ value }: { value: number }) => formatBreakdownAxisValue(value, metric)
          },
          data: values
        }
      ]
    };
  }, [ariaLabel, chartItems, chartLabels, labelFallback, metric, metricLabel, themeRevision]);

  if (isLoading) {
    return (
      <div className="usage-insight-chart-state">
        <Spin size="small" />
        <strong>
          {interfaceCopy('正在加载')}
          {metricLabel}
          {interfaceCopy('分布')}
        </strong>
      </div>
    );
  }

  if (error) {
    return (
      <LoadFailure
        title={interfaceCopy('调用分布加载失败')}
        description={normalizeInsightError(error)}
        onRetry={onRetry}
      />
    );
  }

  if (chartItems.length === 0) {
    return (
      <div className="usage-insight-chart-state is-empty">
        <Empty
          description={
            <Text type="secondary" className="usage-insight-empty-text">
              {emptyDescription}
            </Text>
          }
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  if (!hasCanvas2DContext()) {
    return (
      <UsageInsightBreakdownFallback
        ariaLabel={ariaLabel}
        items={chartItems}
        labelFallback={labelFallback}
        metric={metric}
        onItemClick={onItemClick}
      />
    );
  }

  return (
    <UsageInsightEChart
      ariaLabel={ariaLabel}
      option={option}
      trend={[]}
      onDataIndexClick={
        onItemClick
          ? (index) => {
              const item = chartItems[index];
              if (item) onItemClick(item);
            }
          : undefined
      }
    />
  );
}

function UsageInsightBreakdownFallback({
  ariaLabel,
  items,
  labelFallback = '未知对象',
  metric,
  onItemClick
}: {
  ariaLabel: string;
  items: UsageBreakdown[];
  labelFallback?: string;
  metric: UsageInsightMetric;
  onItemClick?: (item: UsageBreakdown) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      aria-label={ariaLabel}
      className="usage-insight-breakdown-fallback"
      role={onItemClick ? 'group' : 'img'}
    >
      {items.map((item, index) => {
        const label = formatUsageBreakdownLabel(item.label, item.id, labelFallback);
        const value = formatBreakdownItemValue(item, metric);
        if (!onItemClick) {
          return (
            <div
              className="usage-insight-breakdown-fallback-row"
              key={item.id || item.label || String(index)}
            >
              <Text strong>{label}</Text>
              <Text>{value}</Text>
            </div>
          );
        }
        return (
          <button
            type="button"
            className="usage-insight-breakdown-fallback-row usage-insight-breakdown-fallback-row-clickable"
            key={item.id || item.label || String(index)}
            aria-label={interfaceCopy('查看 {{v0}} 的请求', { v0: label })}
            onClick={() => onItemClick(item)}
          >
            <Text strong>{label}</Text>
            <Text>{value}</Text>
          </button>
        );
      })}
    </div>
  );
}

function metricValue(point: UsageTrendPoint, metric: UsageInsightMetric) {
  if (metric === 'tokens') return point.totalTokens;
  if (metric === 'cost') return point.costCents;
  return point.requestCount;
}

function breakdownMetricValue(item: UsageBreakdown, metric: UsageInsightMetric) {
  if (metric === 'tokens') return item.totalTokens;
  if (metric === 'cost') return item.costCents;
  return item.requestCount;
}

function formatBreakdownItemValue(item: UsageBreakdown, metric: UsageInsightMetric) {
  if (metric === 'tokens') return formatTokens(item.totalTokens);
  if (metric === 'cost') return formatCostByCurrency(item.costByCurrency, item.costCents);
  return formatRequestCount(item.requestCount);
}

function formatBreakdownAxisValue(value: number, metric: UsageInsightMetric) {
  if (metric === 'tokens') return formatTokens(value);
  if (metric === 'cost') return formatCost(value);
  return formatRequestCount(value);
}

function usageInsightMetricLabel(metric: UsageInsightMetric) {
  if (metric === 'tokens') return 'Token';
  if (metric === 'cost') return '费用';
  return '请求数';
}

/** Display backend-provided breakdown labels as-is; only fill blanks. */
export function formatUsageBreakdownLabel(label?: string, id?: string, fallback = '未知对象') {
  const rawLabel = label?.trim();
  if (rawLabel && rawLabel !== 'unknown') return rawLabel;
  const rawID = id?.trim();
  if (rawID && rawID !== 'unknown') return rawID;
  return fallback;
}

function formatMetricValue(point: UsageTrendPoint, metric: UsageInsightMetric) {
  if (metric === 'tokens') return formatTokens(point.totalTokens);
  if (metric === 'cost') return formatCost(point.costCents);
  return formatRequestCount(point.requestCount);
}

export function buildTrendTooltipRows(
  point: UsageTrendPoint,
  metric: UsageInsightMetric
): Array<[string, string]> {
  if (metric === 'tokens') {
    const cache = resolveCacheTokenBuckets(point);
    return [
      ['总量', formatTokens(point.totalTokens)],
      ['输入', formatTokens(point.promptTokens)],
      ['输出', formatTokens(point.completionTokens)],
      ...CACHE_TOKEN_SERIES.filter((series) => cache[series.key] > 0).map(
        (series) => [series.label, formatTokens(cache[series.key])] as [string, string]
      )
    ];
  }
  if (metric === 'cost') {
    return [['费用', formatCost(point.costCents)]];
  }
  return [
    ['请求', formatRequestCount(point.requestCount)],
    ['成功', formatRequestCount(point.successCount)],
    ['失败', formatRequestCount(point.failureCount)],
    // Latency percentiles describe the request bucket; only show what the server returned.
    ...(point.latencyP50Ms != null
      ? [['P50 延迟', formatMillisecondsAsSeconds(point.latencyP50Ms)] as [string, string]]
      : []),
    ...(point.latencyP95Ms != null
      ? [['P95 延迟', formatMillisecondsAsSeconds(point.latencyP95Ms)] as [string, string]]
      : [])
  ];
}

function buildBreakdownTooltipRows(
  item: UsageBreakdown,
  metric: UsageInsightMetric
): Array<[string, string]> {
  if (metric === 'tokens') {
    const cache = resolveCacheTokenBuckets(item);
    return [
      ['总量', formatTokens(item.totalTokens)],
      ['输入', formatTokens(item.promptTokens)],
      ['输出', formatTokens(item.completionTokens)],
      ...CACHE_TOKEN_SERIES.filter((series) => cache[series.key] > 0).map(
        (series) => [series.label, formatTokens(cache[series.key])] as [string, string]
      )
    ];
  }
  if (metric === 'cost') {
    return [['费用', formatCostByCurrency(item.costByCurrency, item.costCents)]];
  }
  return [['请求', formatRequestCount(item.requestCount)]];
}

function formatAxisValue(value: number, metric: UsageInsightMetric) {
  if (metric === 'tokens') return formatTokens(value);
  if (metric === 'cost') return formatCompactCost(value);
  return formatCompactNumber(value);
}

function formatCompactNumber(value: number) {
  return formatTokens(value);
}

function formatRequestCount(value: number) {
  return `${value.toLocaleString(interfaceLocale())} 次`;
}

function metricColor(palette: ReturnType<typeof insightChartPalette>, metric: UsageInsightMetric) {
  if (metric === 'tokens') return palette.blue;
  if (metric === 'cost') return palette.violet;
  return palette.teal;
}

function normalizeInsightError(error: Error | string) {
  if (typeof error === 'string') return error;
  return error.message || '用量趋势暂时无法加载，请稍后重试。';
}

let canvas2DSupport: boolean | undefined;

function hasCanvas2DContext(): boolean {
  if (canvas2DSupport !== undefined) return canvas2DSupport;
  if (typeof document === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('jsdom')) {
    canvas2DSupport = false;
    return canvas2DSupport;
  }
  try {
    canvas2DSupport = Boolean(document.createElement('canvas').getContext('2d'));
  } catch {
    canvas2DSupport = false;
  }
  return canvas2DSupport;
}

function insightChartPalette() {
  if (typeof document === 'undefined') {
    return {
      blue: '#7c3aed',
      teal: '#13c2c2',
      violet: '#722ed1',
      tokenInput: '#c4b5fd',
      tokenOutput: '#7c3aed',
      tokenCache: '#36cfc9',
      requestSuccess: '#13c2c2',
      requestFailure: '#dc2626',
      heading: '#0f172a',
      muted: '#64748b',
      border: '#cbd5e1',
      split: 'rgba(148, 163, 184, 0.18)'
    };
  }

  const root = resolveThemeStyleRoot();
  const styles = getComputedStyle(root);
  const token = (employeeName: string, adminName: string, fallback: string) =>
    styles.getPropertyValue(employeeName).trim() ||
    styles.getPropertyValue(adminName).trim() ||
    fallback;

  const blue = token('--app-primary', '--admin-color-primary', '#3264d6');
  const teal = token('--app-runtime', '--admin-color-runtime', '#13c2c2');

  return {
    blue,
    teal,
    violet: token('--app-ai', '--admin-color-model', '#722ed1'),
    tokenInput: '#c4b5fd',
    tokenOutput: blue,
    tokenCache: '#36cfc9',
    requestSuccess: teal,
    requestFailure: token('--app-danger', '--admin-color-error', '#dc2626'),
    heading: token('--app-heading', '--admin-color-text-heading', '#0f172a'),
    muted: token('--app-muted', '--admin-color-text-secondary', '#64748b'),
    border: token('--app-border', '--admin-color-border', '#cbd5e1'),
    split: token('--app-border-soft', '--admin-color-split', 'rgba(148, 163, 184, 0.18)')
  };
}

function tooltipMarkup(title: string, rows: Array<[string, string]>) {
  return [
    `<div class="usage-insight-tooltip-title">${escapeHtml(title)}</div>`,
    ...rows.map(
      ([label, value]) =>
        `<div class="usage-insight-tooltip-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(
          value
        )}</strong></div>`
    )
  ].join('');
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return char;
    }
  });
}
