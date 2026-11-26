import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  ChartCanvas as SharedChartCanvas,
  type EChartsCoreOption
} from '@keeco/components/advanced/ChartCanvas';
import { Empty, Spin, Typography } from '@keeco/components/basic';
import { useMemo } from 'react';
import { type CostByCurrency, type UsageBreakdown, type UsageTrendPoint } from '@keeco/shared/api';
import { CACHE_TOKEN_SERIES, resolveCacheTokenBuckets } from '@keeco/shared/domain';

const { Text } = Typography;

interface AppUsageTrendChartProps {
  items: UsageTrendPoint[];
  formatTokens: (value: number) => string;
  formatCost: (costs: CostByCurrency[] | undefined, fallbackCnyCents?: number) => string;
  formatDate: (value: string) => string;
  isLoading?: boolean;
  error?: Error | string | null;
  onRetry?: () => void;
}

interface AppUsageBreakdownChartProps {
  items: UsageBreakdown[];
  formatTokens: (value: number) => string;
  formatCost: (costs: CostByCurrency[] | undefined, fallbackCnyCents?: number) => string;
  metric?: AppUsageBreakdownMetric;
  valueFormatter?: (value: number) => string;
  valueLabel?: string;
  isLoading?: boolean;
  error?: Error | string | null;
  onRetry?: () => void;
}

type AppUsageBreakdownMetric = 'tokens' | 'cost' | 'requests';
type AppUsageTrendMetric =
  'requests' | 'cost' | 'tokens' | 'latency_p50' | 'latency_p95' | 'latency_p99';

interface AppUsageMetricTrendChartProps {
  items: UsageTrendPoint[];
  metric: AppUsageTrendMetric;
  title: string;
  formatValue: (value: number) => string;
  formatDate: (value: string) => string;
  emptyDescription?: string;
  isLoading?: boolean;
  error?: Error | string | null;
  onRetry?: () => void;
}

export function AppUsageTrendChart({
  items,
  formatTokens,
  formatCost,
  formatDate,
  isLoading = false,
  error,
  onRetry
}: AppUsageTrendChartProps) {
  const interfaceLanguage = useInterfaceLanguage();
  const points = useMemo(() => items.slice(-14), [items]);
  const option = useMemo<EChartsCoreOption>(() => {
    const palette = appChartPalette();
    const label = (source: string) => interfaceCopy(source, {}, interfaceLanguage);
    return {
      aria: {
        enabled: true,
        label: {
          description: label(
            '个人调用趋势图，按时间展示输入、输出、隐式缓存命中、显式缓存读取和显式缓存创建 Token。'
          )
        }
      },
      color: [palette.blue, palette.teal, palette.violet, palette.amber],
      grid: { left: 46, right: 42, top: 44, bottom: 34 },
      legend: {
        type: 'scroll',
        left: 0,
        pageTextStyle: { color: palette.muted },
        pageIconColor: palette.muted,
        top: 2,
        right: 0,
        itemWidth: 10,
        itemHeight: 8,
        textStyle: { color: palette.muted, fontSize: 12 }
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const point = points[index];
          if (!point) return '';
          const cache = resolveCacheTokenBuckets(point);
          return tooltipMarkup(formatDate(point.bucket), [
            [label('总 Token'), formatTokens(point.totalTokens)],
            [label('输入 Token'), formatTokens(point.promptTokens)],
            [label('输出 Token'), formatTokens(point.completionTokens)],
            ...CACHE_TOKEN_SERIES.filter((series) => cache[series.key] > 0).map(
              (series) => [label(series.label), formatTokens(cache[series.key])] as [string, string]
            ),
            [label('请求数'), formatRequestCount(point.requestCount, formatTokens)],
            [label('费用'), formatCost(point.costByCurrency, point.costCents)]
          ]);
        }
      },
      xAxis: {
        type: 'category',
        data: points.map((item) => formatDate(item.bucket)),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.muted, fontSize: 11 }
      },
      yAxis: [
        {
          type: 'value',
          axisLabel: {
            color: palette.muted,
            formatter: (value: number) => formatTokens(value)
          },
          splitLine: { lineStyle: { color: palette.split } }
        },
        {
          type: 'value',
          axisLabel: {
            color: palette.amber,
            formatter: (value: number) => formatTokens(value)
          },
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false }
        }
      ],
      series: [
        {
          name: label('输入 Token'),
          type: 'bar',
          stack: 'tokens',
          barMaxWidth: 26,
          emphasis: { focus: 'series' },
          data: points.map((item) => item.promptTokens)
        },
        {
          name: label('输出 Token'),
          type: 'bar',
          stack: 'tokens',
          barMaxWidth: 26,
          emphasis: { focus: 'series' },
          data: points.map((item) => item.completionTokens)
        },
        ...CACHE_TOKEN_SERIES.map((series) => ({
          name: label(series.label),
          type: 'bar' as const,
          stack: 'tokens',
          barMaxWidth: 26,
          emphasis: { focus: 'series' as const },
          itemStyle: { color: series.color },
          data: points.map((item) => resolveCacheTokenBuckets(item)[series.key])
        })),
        {
          name: label('请求数'),
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 6,
          lineStyle: { width: 2 },
          data: points.map((item) => item.requestCount)
        }
      ]
    };
  }, [formatCost, formatDate, formatTokens, interfaceLanguage, points]);

  if (isLoading) {
    return <AppChartLoading label={interfaceCopy('正在加载趋势')} />;
  }

  if (error) {
    return <AppChartError error={error} onRetry={onRetry} />;
  }

  if (!points.some((point) => point.totalTokens > 0 || point.requestCount > 0)) {
    return <AppChartEmpty description={interfaceCopy('暂无趋势数据')} />;
  }

  if (!hasCanvas2DContext()) {
    return (
      <AppTrendFallback
        points={points}
        formatTokens={formatTokens}
        formatCost={formatCost}
        formatDate={formatDate}
      />
    );
  }

  return <AppEChart ariaLabel="个人调用趋势图" option={option} />;
}

export function AppUsageMetricTrendChart({
  items,
  metric,
  title,
  formatValue,
  formatDate,
  emptyDescription = '暂无趋势数据',
  isLoading = false,
  error,
  onRetry
}: AppUsageMetricTrendChartProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const points = useMemo(() => items.slice(-14), [items]);
  const values = useMemo(
    () => points.map((item) => trendMetricValue(item, metric)),
    [metric, points]
  );
  const option = useMemo<EChartsCoreOption>(() => {
    const palette = appChartPalette();
    return {
      aria: {
        enabled: true,
        label: { description: `个人${title}趋势图。` }
      },
      color: [palette.blue],
      grid: { left: 48, right: 22, top: 26, bottom: 34 },
      tooltip: {
        trigger: 'axis',
        confine: true,
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const point = points[index];
          if (!point) return '';
          return tooltipMarkup(formatDate(point.bucket), [
            [title, formatValue(values[index] ?? 0)]
          ]);
        }
      },
      xAxis: {
        type: 'category',
        data: points.map((item) => formatDate(item.bucket)),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.muted, fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        axisLabel: {
          color: palette.muted,
          formatter: (value: number) => formatValue(value)
        },
        splitLine: { lineStyle: { color: palette.split } }
      },
      series: [
        {
          name: title,
          type: 'line',
          smooth: true,
          symbolSize: 6,
          lineStyle: { width: 2 },
          areaStyle: { opacity: 0.08 },
          data: values
        }
      ]
    };
  }, [formatDate, formatValue, points, title, values]);

  if (isLoading) {
    return <AppChartLoading label={interfaceCopy('正在加载{{v0}}趋势', { v0: title })} />;
  }

  if (error) {
    return <AppChartError error={error} onRetry={onRetry} />;
  }

  if (!values.some((value) => value > 0)) {
    return <AppChartEmpty description={emptyDescription} />;
  }

  if (!hasCanvas2DContext()) {
    return (
      <AppMetricTrendFallback
        points={points}
        title={title}
        values={values}
        formatValue={formatValue}
        formatDate={formatDate}
      />
    );
  }

  return <AppEChart ariaLabel={`个人${title}趋势图`} option={option} />;
}

export function AppUsageBreakdownChart({
  items,
  formatTokens,
  formatCost,
  metric = 'tokens',
  valueFormatter,
  valueLabel,
  isLoading = false,
  error,
  onRetry
}: AppUsageBreakdownChartProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const formatMetricValue =
    valueFormatter ??
    (metric === 'cost'
      ? (value: number) => formatCost(undefined, value)
      : metric === 'requests'
        ? (value: number) => formatRequestCount(value, formatTokens)
        : formatTokens);
  const metricLabel =
    valueLabel ?? (metric === 'cost' ? '费用' : metric === 'requests' ? '请求数' : 'Token');
  const chartItems = useMemo(
    () =>
      items
        .filter((item) => breakdownMetricValue(item, metric) > 0)
        .slice()
        .sort((a, b) => breakdownMetricValue(b, metric) - breakdownMetricValue(a, metric))
        .slice(0, 6),
    [items, metric]
  );
  const option = useMemo<EChartsCoreOption>(() => {
    const palette = appChartPalette();
    const values = chartItems.map((item) => breakdownMetricValue(item, metric));
    return {
      aria: {
        enabled: true,
        label: { description: `个人${metricLabel}排行横向柱状图。` }
      },
      color: [palette.blue],
      grid: { left: 10, right: 54, top: 8, bottom: 24, containLabel: true },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const item = chartItems[index];
          if (!item) return '';
          return tooltipMarkup(displayUsageLabel(item.label), [
            ['Token', formatTokens(item.totalTokens)],
            ['请求数', formatRequestCount(item.requestCount, formatTokens)],
            ['费用', formatCost(item.costByCurrency, item.costCents)]
          ]);
        }
      },
      xAxis: {
        type: 'value',
        splitNumber: 3,
        axisLabel: {
          color: palette.muted,
          hideOverlap: true,
          margin: 8,
          formatter: (value: number) => formatMetricValue(value)
        },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: palette.split } }
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: chartItems.map((item) => displayUsageLabel(item.label)),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.text,
          fontSize: 12,
          overflow: 'truncate',
          width: 118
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
            formatter: ({ value }: { value: number }) => formatMetricValue(value)
          },
          data: values
        }
      ]
    };
  }, [chartItems, formatCost, formatMetricValue, formatTokens, metric, metricLabel]);

  if (isLoading) {
    return <AppChartLoading label={interfaceCopy('正在加载{{v0}}分布', { v0: metricLabel })} />;
  }

  if (error) {
    return <AppChartError error={error} onRetry={onRetry} />;
  }

  if (chartItems.length === 0) {
    return <AppChartEmpty description={interfaceCopy('暂无用量数据')} />;
  }

  if (!hasCanvas2DContext()) {
    return (
      <AppBreakdownFallback
        items={chartItems}
        formatCost={formatCost}
        metric={metric}
        formatMetricValue={formatMetricValue}
      />
    );
  }

  return <AppEChart ariaLabel="个人用量排行图" option={option} />;
}

function AppEChart({ ariaLabel, option }: { ariaLabel: string; option: EChartsCoreOption }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return <SharedChartCanvas ariaLabel={ariaLabel} option={option} />;
}

function AppTrendFallback({
  points,
  formatTokens,
  formatCost,
  formatDate
}: {
  points: UsageTrendPoint[];
  formatTokens: (value: number) => string;
  formatCost: (costs: CostByCurrency[] | undefined, fallbackCnyCents?: number) => string;
  formatDate: (value: string) => string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      aria-label={interfaceCopy('个人调用趋势图')}
      className="app-usage-chart-fallback"
      role="img"
    >
      {points.map((point) => (
        <div className="app-usage-chart-fallback-row" key={point.bucket}>
          <Text strong>{formatDate(point.bucket)}</Text>
          <Text>{formatTokens(point.totalTokens)}</Text>
          <Text type="secondary">{formatCost(point.costByCurrency, point.costCents)}</Text>
        </div>
      ))}
    </div>
  );
}

function AppMetricTrendFallback({
  points,
  title,
  values,
  formatValue,
  formatDate
}: {
  points: UsageTrendPoint[];
  title: string;
  values: number[];
  formatValue: (value: number) => string;
  formatDate: (value: string) => string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      aria-label={interfaceCopy('个人{{v0}}趋势图', { v0: title })}
      className="app-usage-chart-fallback"
      role="img"
    >
      {points.map((point, index) => (
        <div className="app-usage-chart-fallback-row" key={point.bucket}>
          <Text strong>{formatDate(point.bucket)}</Text>
          <Text>{title}</Text>
          <Text type="secondary">{formatValue(values[index] ?? 0)}</Text>
        </div>
      ))}
    </div>
  );
}

function AppBreakdownFallback({
  items,
  formatCost,
  metric,
  formatMetricValue
}: {
  items: UsageBreakdown[];
  formatCost: (costs: CostByCurrency[] | undefined, fallbackCnyCents?: number) => string;
  metric: AppUsageBreakdownMetric;
  formatMetricValue: (value: number) => string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      aria-label={interfaceCopy('个人用量排行图')}
      className="app-usage-chart-fallback"
      role="img"
    >
      {items.map((item, index) => (
        <div
          className="app-usage-chart-fallback-row"
          key={`${item.id || item.label || 'unknown'}-${index}`}
        >
          <Text strong>{displayUsageLabel(item.label)}</Text>
          <Text>{formatMetricValue(breakdownMetricValue(item, metric))}</Text>
          <Text type="secondary">{formatCost(item.costByCurrency, item.costCents)}</Text>
        </div>
      ))}
    </div>
  );
}

function trendMetricValue(item: UsageTrendPoint, metric: AppUsageTrendMetric): number {
  switch (metric) {
    case 'requests':
      return item.requestCount;
    case 'cost':
      return item.costCents;
    case 'latency_p50':
      return item.latencyP50Ms ?? 0;
    case 'latency_p95':
      return item.latencyP95Ms ?? 0;
    case 'latency_p99':
      return item.latencyP99Ms ?? 0;
    case 'tokens':
    default:
      return item.totalTokens;
  }
}

function breakdownMetricValue(item: UsageBreakdown, metric: AppUsageBreakdownMetric): number {
  switch (metric) {
    case 'cost':
      return item.costCents;
    case 'requests':
      return item.requestCount;
    case 'tokens':
    default:
      return item.totalTokens;
  }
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

function AppChartEmpty({ description }: { description: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="app-usage-chart-empty">
      <Empty
        description={
          <Text type="secondary" className="app-usage-chart-empty-text">
            {description}
          </Text>
        }
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    </div>
  );
}

function AppChartLoading({ label }: { label: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="app-usage-chart-empty app-usage-chart-loading">
      <Spin size="small" />
      <Text type="secondary" className="app-usage-chart-empty-text">
        {label}
      </Text>
    </div>
  );
}

function AppChartError({ error, onRetry }: { error: Error | string; onRetry?: () => void }) {
  return (
    <LoadFailure
      title={interfaceCopy('图表加载失败')}
      description={normalizeChartError(error)}
      onRetry={onRetry}
    />
  );
}

function appChartPalette() {
  if (typeof document === 'undefined') {
    return {
      blue: '#7c3aed',
      teal: '#13c2c2',
      violet: '#722ed1',
      amber: '#fa8c16',
      heading: '#0f172a',
      text: '#334155',
      muted: '#64748b',
      border: '#cbd5e1',
      split: 'rgba(148, 163, 184, 0.18)'
    };
  }

  const root = document.querySelector('.self-theme') ?? document.documentElement;
  const styles = getComputedStyle(root);
  const token = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;

  return {
    blue: token('--app-primary', '#3264d6'),
    teal: token('--app-runtime', '#13c2c2'),
    violet: token('--app-ai', '#722ed1'),
    amber: token('--app-warning', '#fa8c16'),
    heading: token('--app-heading', '#0f172a'),
    text: token('--app-text', '#334155'),
    muted: token('--app-muted', '#64748b'),
    border: token('--app-border', '#cbd5e1'),
    split: token('--app-border-soft', 'rgba(148, 163, 184, 0.18)')
  };
}

function tooltipMarkup(title: string, rows: Array<[string, string]>) {
  return [
    `<div class="app-usage-tooltip-title">${escapeHtml(title)}</div>`,
    ...rows.map(
      ([label, value]) =>
        `<div class="app-usage-tooltip-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(
          value
        )}</strong></div>`
    )
  ].join('');
}

function displayUsageLabel(label?: string | null) {
  return label?.trim() || '未知模型';
}

function formatRequestCount(value: number, formatValue: (value: number) => string) {
  return `${formatValue(value)} 次`;
}

function normalizeChartError(error: Error | string) {
  if (typeof error === 'string') return error;
  return error.message || '图表暂时无法加载，请稍后重试。';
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
