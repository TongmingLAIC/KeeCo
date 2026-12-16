import { ChartCanvas, type EChartsCoreOption } from '@keeco/components/advanced/ChartCanvas';
import { ActionSurface, ContentState, theme } from '@keeco/components/basic';
import { Activity, ChartColumn, HardDrive } from 'lucide-react';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { useMemo } from 'react';
import type {
  MetricDefinition,
  MetricsRangePoint
} from '@keeco/shared/hooks/platformServiceMonitor';

export function formatDuration(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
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

export function ServiceTrend({
  metric,
  points,
  loading
}: {
  metric: MetricDefinition;
  points?: MetricsRangePoint[];
  loading: boolean;
}) {
  const { token } = theme.useToken();
  const option = useMemo<EChartsCoreOption | null>(() => {
    if (!points?.length) return null;
    const peak = points.reduce((a, b) => (a.v > b.v ? a : b));
    const format = (v: number) => formatMetricValue(v, metric.unit);
    const clock = (sec: number) => new Date(sec * 1000).toLocaleTimeString();
    return {
      animation: false,
      grid: { left: 8, right: 30, top: 34, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'axis',
        renderMode: 'richText',
        formatter: (list: { dataIndex: number }[]) => {
          const p = points[list[0]?.dataIndex ?? -1];
          return p ? clock(p.t) + ' · ' + format(p.v) : '';
        }
      },
      xAxis: {
        type: 'time',
        boundaryGap: [0, 0],
        splitNumber: 10,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          hideOverlap: true,
          margin: 12,
          formatter: (time: number) => clock(time / 1000)
        }
      },
      yAxis: {
        type: 'value',
        min: 0,
        splitNumber: 4,
        axisLabel: { formatter: (v: number) => (metric.unit === '%' ? v + '%' : format(v)) }
      },
      series: [
        {
          type: 'line',
          symbol: 'emptyCircle',
          symbolSize: points.length > 40 ? 0 : 6,
          showSymbol: true,
          lineStyle: { width: 3 },
          itemStyle: { color: token.colorPrimary },
          areaStyle: {
            opacity: 0.16,
            color: {
              type: 'linear',
              x: 0,
              x2: 0,
              y: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: token.colorPrimary },
                { offset: 1, color: token.colorBgContainer }
              ]
            }
          },
          data: points.map((p) =>
            p === peak
              ? {
                  value: [p.t * 1000, p.v],
                  symbolSize: 10,
                  label: {
                    position: 'top',
                    show: true,
                    align: p === points.at(-1) ? 'right' : p === points[0] ? 'left' : 'center',
                    distance: 6,
                    backgroundColor: token.colorTextHeading,
                    color: token.colorBgContainer,
                    borderRadius: token.borderRadiusSM,
                    padding: [5, 14],
                    formatter: format(p.v)
                  }
                }
              : [p.t * 1000, p.v]
          )
        }
      ]
    };
  }, [metric, points, token]);
  if (!option)
    return (
      <ContentState busy={loading} title={loading ? '正在读取指标' : '所选时间范围内没有采样'} />
    );
  return <ChartCanvas ariaLabel={metric.title} option={option} />;
}

export function MetricCardGroup({
  metrics,
  series,
  loading,
  onSelect,
  active
}: {
  metrics: MetricDefinition[];
  series?: Record<string, MetricsRangePoint[]>;
  loading: boolean;
  active?: string;
  onSelect: (metric: MetricDefinition) => void;
}) {
  return (
    <MetricGrid label="监控指标">
      {metrics.map((metric, i) => {
        const average = windowAverage(series?.[metric.key]);
        return (
          <ActionSurface
            key={metric.key}
            className="services-monitor-action"
            selected={active == null ? undefined : metric.key === active}
            aria-label={(active == null ? '放大查看 ' : '切换至 ') + metric.title}
            onActivate={() => onSelect(metric)}
          >
            <MetricCard
              icon={[HardDrive, Activity, ChartColumn][i % 3]}
              label={metric.title}
              loading={loading && !series}
              unavailable={average === null}
              value={average === null ? '—' : formatMetricValue(average, metric.unit)}
              meta={average === null && !loading ? '暂无采样' : '所选时段均值'}
            />
          </ActionSurface>
        );
      })}
    </MetricGrid>
  );
}
