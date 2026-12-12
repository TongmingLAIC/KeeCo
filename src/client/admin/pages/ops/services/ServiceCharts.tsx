/**
 * 服务指标卡与放大弹窗：曲线与数值全部来自后端真实采样；
 * 卡片数值 = 所选时段均值，放大视图区分均值与最新采样。
 */
import {
  ChartCanvas as SharedChartCanvas,
  type EChartsCoreOption
} from '@keeco/components/advanced/ChartCanvas';
import { ActionSurface, Empty, Modal, Skeleton, Tooltip, theme } from '@keeco/components/basic';
import { Maximize2 } from 'lucide-react';
import { useMemo } from 'react';
import type {
  MetricDefinition,
  MetricsRangePoint
} from '@keeco/shared/hooks/platformServiceMonitor';

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分钟`;
  return `${total} 秒`;
}

export function formatMetricValue(value: number, unit: MetricDefinition['unit']): string {
  switch (unit) {
    case '%':
      return `${value.toFixed(1)}%`;
    case 'MB':
      return `${value >= 1024 ? (value / 1024).toFixed(2) + ' GB' : value.toFixed(1) + ' MB'}`;
    case 'qps':
      return `${value.toFixed(1)} 次/秒`;
    case 'b/s':
      return `${(value / 1024).toFixed(1)} KB/s`;
    case 'duration':
      return formatDuration(value);
    default:
      return `${Math.round(value)}`;
  }
}

/** 所选时段均值；无采样返回 null。 */
export function windowAverage(points: MetricsRangePoint[] | undefined): number | null {
  if (!points || points.length === 0) return null;
  let sum = 0;
  for (const point of points) sum += point.v;
  return sum / points.length;
}

export function latestValue(points: MetricsRangePoint[] | undefined): number | null {
  if (!points || points.length === 0) return null;
  return points[points.length - 1]!.v;
}

function chartOption(
  color: string,
  points: MetricsRangePoint[],
  formatValue: (value: number) => string
): EChartsCoreOption {
  return {
    animation: false,
    grid: { left: 8, right: 8, top: 10, bottom: 6, containLabel: false },
    tooltip: {
      trigger: 'axis',
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as { value: [number, number] } | undefined;
        if (!first) return '';
        return `${formatClock(first.value[0] / 1000)} · <b>${formatValue(Number(first.value[1]))}</b>`;
      }
    },
    xAxis: {
      type: 'time',
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { show: false },
      splitLine: { show: false }
    },
    yAxis: {
      type: 'value',
      min: 0,
      axisLabel: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { width: 1 } }
    },
    series: [
      {
        type: 'line',
        data: points.map((point) => [point.t * 1000, point.v]),
        showSymbol: false,
        lineStyle: { color, width: 2 },
        areaStyle: { color, opacity: 0.12 },
        smooth: true
      }
    ]
  };
}

function formatClock(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function MetricCard({
  metric,
  points,
  loading,
  onEnlarge
}: {
  metric: MetricDefinition;
  points: MetricsRangePoint[] | undefined;
  loading: boolean;
  onEnlarge: () => void;
}) {
  const color = theme.useToken().token.colorPrimary;
  const option = useMemo(
    () =>
      points && points.length > 0
        ? chartOption(color, points, (value) => formatMetricValue(value, metric.unit))
        : null,
    [color, points, metric.unit]
  );
  const average = windowAverage(points);
  return (
    <Tooltip title="点击放大查看">
      <div className="services-monitor-card">
        <ActionSurface
          className="services-monitor-action"
          aria-label={`放大查看 ${metric.title}`}
          onActivate={onEnlarge}
        >
          <div className="services-monitor-card-head">
            <span className="services-monitor-card-title">{metric.title}</span>
            <Maximize2 size={14} className="services-monitor-zoom" />
          </div>
          <div className="services-monitor-value">
            {average === null ? '—' : formatMetricValue(average, metric.unit)}
          </div>
          <div className="services-monitor-sub">所选时段均值</div>
          <div className="services-monitor-chart">
            {loading && !points ? (
              <Skeleton active paragraph={{ rows: 2 }} title={false} />
            ) : option ? (
              <SharedChartCanvas option={option} height={96} ariaLabel={metric.title} />
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选时间范围内没有采样" />
            )}
          </div>
        </ActionSurface>
      </div>
    </Tooltip>
  );
}

/** 指标放大弹窗：完整曲线 + 最新采样值（与卡片均值区分）。 */
export function ChartModal({
  open,
  metric,
  points,
  rangeLabel,
  onClose
}: {
  open: boolean;
  metric: MetricDefinition | null;
  points: MetricsRangePoint[] | undefined;
  rangeLabel: string;
  onClose: () => void;
}) {
  const color = theme.useToken().token.colorPrimary;
  const option = useMemo(
    () =>
      open && metric && points && points.length > 0
        ? chartOption(color, points, (value) => formatMetricValue(value, metric.unit))
        : null,
    [open, metric, points, color]
  );
  const latest = latestValue(points);
  const latestAt = points && points.length > 0 ? points[points.length - 1]!.t : null;
  return (
    <Modal
      open={open && Boolean(metric)}
      title={metric ? metric.title : ''}
      overlaySize="standard"
      onCancel={onClose}
      footer={null}
      destroyOnHidden
    >
      <div className="services-monitor-modal-toolbar">
        <span className="services-modal-time">{rangeLabel}</span>
        {latestAt !== null && (
          <span className="services-modal-time">最新采样 · {formatClock(latestAt)}</span>
        )}
      </div>
      <div className="services-monitor-modal-value">
        {latest === null ? '—' : formatMetricValue(latest, metric?.unit ?? 'count')}
      </div>
      {latest !== null && <div className="services-monitor-sub">最新采样</div>}
      <div className="services-monitor-modal-chart">
        {option ? (
          <SharedChartCanvas option={option} height={320} ariaLabel={metric?.title ?? ''} />
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选时间范围内没有采样" />
        )}
      </div>
    </Modal>
  );
}

/** 一组指标卡（主要指标 / 更多指标）。 */
export function MetricCardGroup({
  metrics,
  series,
  loading,
  onEnlarge
}: {
  metrics: MetricDefinition[];
  series: Record<string, MetricsRangePoint[]> | undefined;
  loading: boolean;
  onEnlarge: (metric: MetricDefinition) => void;
}) {
  return (
    <div className="services-monitor-grid">
      {metrics.map((metric) => (
        <MetricCard
          key={metric.key}
          metric={metric}
          points={series?.[metric.key]}
          loading={loading}
          onEnlarge={() => onEnlarge(metric)}
        />
      ))}
    </div>
  );
}
