import { ChartCanvas, type EChartsCoreOption } from '@keeco/components/advanced/ChartCanvas';
import { ActionSurface, ContentState, theme } from '@keeco/components/basic';
import { Activity, Cpu, HardDrive, MemoryStick } from 'lucide-react';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { useMemo } from 'react';
import chartIcon from './chart.svg';
import collectionIcon from './collection.svg';
import databaseIcon from './database.svg';
import { formatDuration, formatMetricValue } from './service-metric';
import type {
  MetricDefinition,
  MetricsRangePoint
} from '@keeco/shared/hooks/platformServiceMonitor';

export { formatDuration, formatMetricValue };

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
  enlarged = false,
  from,
  to,
  relative,
  loading
}: {
  metric: MetricDefinition;
  points?: MetricsRangePoint[];
  enlarged?: boolean;
  from?: number;
  to?: number;
  relative: boolean;
  loading: boolean;
}) {
  const { token } = theme.useToken();
  const option = useMemo<EChartsCoreOption | null>(() => {
    if (!points?.length) return null;
    const peak = points.reduce((a, b) => (a.v > b.v ? a : b));
    const format = (v: number) => formatMetricValue(v, metric.unit);
    const clock = (sec: number) =>
      new Date(sec * 1000).toLocaleTimeString('zh-CN', { hour12: false });
    const tick = (time: number) => {
      const seconds = time / 1000;
      if (!relative || to == null) return clock(seconds);
      const delta = Math.round(to - seconds);
      if (delta === 0) return '当前';
      return delta < 60 ? delta + ' 秒前' : Math.round(delta / 60) + ' 分钟前';
    };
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
        type: from != null && to != null ? 'value' : 'time',
        splitLine: { show: false },
        min: from != null ? from * 1000 : undefined,
        max: to != null ? to * 1000 : undefined,
        interval:
          from != null && to != null
            ? ((to - from) * 1000) / (to - from === 3600 ? 12 : 5)
            : undefined,
        boundaryGap: [0, 0],
        splitNumber: 10,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          hideOverlap: true,
          margin: 12,
          formatter: tick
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
            !enlarged && p === peak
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
  }, [metric, points, token, enlarged, from, to, relative]);
  if (!option)
    return (
      <ContentState busy={loading} title={loading ? '正在读取指标' : '所选时间范围内没有采样'} />
    );
  return <ChartCanvas ariaLabel={metric.title} option={option} />;
}

const metricIcons = new Map([
  ['cpu', Cpu],
  ['mem', MemoryStick],
  ['rss', MemoryStick],
  ['heap', MemoryStick],
  ['disk', HardDrive]
]);

const monitorIcons = new Map([
  ['cpu', chartIcon],
  ['mem', collectionIcon],
  ['disk', databaseIcon]
]);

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
      {metrics.map((metric) => {
        const average = windowAverage(series?.[metric.key]);
        const illustration = active == null ? undefined : monitorIcons.get(metric.key);
        return (
          <ActionSurface
            key={metric.key}
            className="services-monitor-action"
            selected={active == null ? undefined : metric.key === active}
            aria-label={(active == null ? '放大查看 ' : '切换至 ') + metric.title}
            onActivate={() => onSelect(metric)}
          >
            {illustration && <img className="services-monitor-icon" src={illustration} alt="" />}
            <MetricCard
              icon={illustration ? undefined : (metricIcons.get(metric.key) ?? Activity)}
              label={metric.title}
              loading={loading && !series}
              unavailable={average === null}
              value={average === null ? '—' : formatMetricValue(average, metric.unit)}
              meta={
                average === null && !loading
                  ? '暂无采样'
                  : active == null
                    ? '所选时段均值'
                    : undefined
              }
            />
          </ActionSurface>
        );
      })}
    </MetricGrid>
  );
}
