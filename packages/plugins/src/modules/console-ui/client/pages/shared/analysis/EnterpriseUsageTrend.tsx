import { useEffect, useMemo, useRef, useState } from 'react';
import { ChartCanvas, type EChartsType } from '@keeco/components/advanced/ChartCanvas';
import { RangeInput } from '@keeco/components/basic/SpecialFields';
import { theme } from '@keeco/components/basic';
import { formatAxisValue, formatMetricValue, type AnalysisTrendMetric } from './analysisMetrics';
import './EnterpriseUsageTrend.css';

type TrendPoint = {
  x: string;
  y: number | null;
  display?: string;
  detail?: string;
};

function pointLabel(point: TrendPoint, metric: AnalysisTrendMetric) {
  return (
    point.detail ??
    point.display ??
    (point.y === null ? '未返回' : formatMetricValue(point.y, metric))
  );
}

export function EnterpriseUsageTrend({
  data,
  metric,
  label,
  onSelect
}: {
  data: TrendPoint[];
  onSelect?: (index: number) => void;
  metric: AnalysisTrendMetric;
  label: string;
}) {
  const { token } = theme.useToken();
  const chart = useRef<EChartsType | null>(null);
  const [index, setIndex] = useState(0);
  const current = Math.min(index, data.length - 1);
  const point = data[current];
  useEffect(() => {
    const instance = chart.current;
    if (!instance || !onSelect) return;
    const renderer = instance.getZr();
    const select = ({ offsetX, offsetY }: { offsetX: number; offsetY: number }) => {
      const point = [offsetX, offsetY];
      if (!instance.containPixel({ gridIndex: 0 }, point)) return;
      const i = instance.convertFromPixel({ xAxisIndex: 0 }, offsetX);
      if (typeof i === 'number' && data[i]) onSelect(i);
    };
    renderer.on('click', select);
    return () => {
      renderer.off('click', select);
    };
  }, [data, onSelect]);
  const option = useMemo(() => {
    const peak = data.reduce(
      (max, point, i) => ((point.y ?? 0) > (data[max]!.y ?? 0) ? i : max),
      0
    );
    return {
      animation: false,
      grid: { left: 8, right: 28, top: 32, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: token.colorPrimaryBorder } },
        renderMode: 'richText',
        formatter: (items: { dataIndex: number }[]) => {
          const point = data[items[0]?.dataIndex ?? -1];
          return point ? `${point.x} · ${label}\n${pointLabel(point, metric)}` : '';
        }
      },
      xAxis: {
        type: 'category',
        data: data.map((point) => point.x),
        boundaryGap: false,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { margin: 14, hideOverlap: true, showMinLabel: true, showMaxLabel: true }
      },
      yAxis: {
        type: 'value',
        min: 0,
        minInterval: metric === 'requests' ? 1 : undefined,
        splitNumber: 4,
        axisLabel: {
          margin: 12,
          formatter: (value: number) =>
            data[0]?.display != null || (metric === 'requests' && value < 10_000)
              ? value.toLocaleString('zh-CN', { maximumFractionDigits: 6 })
              : formatAxisValue(value, metric)
        }
      },
      series: [
        {
          type: 'line',
          name: label,
          symbol: 'emptyCircle',
          showAllSymbol: true,
          symbolSize: data.length > 32 ? 0 : data.length > 16 ? 4 : 7,
          itemStyle: { color: token.colorPrimary },
          lineStyle: { width: 3 },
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
          data: data.map((point, i) =>
            i !== peak || !point.y
              ? point.y
              : {
                  value: point.y,
                  symbol: 'circle',
                  symbolSize: 12,
                  label: {
                    show: true,
                    position: 'top',
                    align:
                      i < data.length * 0.15
                        ? 'left'
                        : i >= (data.length - 1) * 0.85
                          ? 'right'
                          : 'center',
                    distance: 6,
                    formatter: point.display ?? formatMetricValue(point.y, metric),
                    backgroundColor: token.colorTextHeading,
                    color: token.colorBgContainer,
                    borderRadius: token.borderRadiusSM,
                    padding: [6, 18]
                  }
                }
          )
        }
      ]
    };
  }, [data, label, metric, token]);
  const show = (next: number) => {
    setIndex(next);
    chart.current?.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: next });
  };
  return (
    <div className="enterprise-usage-chart" data-interactive={onSelect ? true : undefined}>
      <ChartCanvas
        option={option}
        ariaLabel={label}
        onReady={(instance) => {
          chart.current = instance;
        }}
      />
      {point && (
        <RangeInput
          className="keeco-chart-cursor"
          min={0}
          max={data.length - 1}
          value={current}
          aria-label={`逐点查看${label}${onSelect ? '，按回车查看当日' : ''}`}
          aria-valuetext={`${point.x}：${pointLabel(point, metric)}`}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && onSelect) {
              event.preventDefault();
              onSelect(current);
            }
          }}
          onChange={(event) => show(event.currentTarget.valueAsNumber)}
          onFocus={() => show(current)}
          onBlur={() => chart.current?.dispatchAction({ type: 'hideTip' })}
        />
      )}
    </div>
  );
}
