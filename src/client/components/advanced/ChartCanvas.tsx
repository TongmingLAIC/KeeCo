import { theme } from 'antd';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent
} from 'echarts/components';
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core';
import { SVGRenderer } from 'echarts/renderers';
import { useEffect, useRef, type CSSProperties } from 'react';
import './ChartCanvas.css';
import { chartTypography } from './chartTypography';

use([
  BarChart,
  LineChart,
  PieChart,
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  SVGRenderer
]);
export type { EChartsCoreOption, EChartsType } from 'echarts/core';

/** Business options describe data; the shared surface owns theme and resize lifecycle. */
export function ChartCanvas({
  option,
  height,
  ariaLabel = '数据图表',
  className,
  onReady
}: {
  option: EChartsCoreOption | null;
  height?: number;
  ariaLabel?: string;
  className?: string;
  onReady?: (chart: EChartsType) => void;
}) {
  const { token } = theme.useToken();
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<EChartsType | null>(null);
  const ready = useRef(onReady);
  ready.current = onReady;
  useEffect(() => {
    if (!host.current) return;
    const chart = init(host.current, undefined, {
      renderer: 'svg',
      width: host.current.clientWidth || 640,
      height: host.current.clientHeight || 240
    });
    instance.current = chart;
    ready.current?.(chart);
    const resize = () => chart.resize({ width: 'auto', height: 'auto' });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize);
    observer?.observe(host.current);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      chart.dispose();
      instance.current = null;
    };
  }, []);
  useEffect(() => {
    if (!option) {
      instance.current?.clear();
      return;
    }
    type Part = Record<string, unknown>;
    const merge = (value: unknown, defaults: (item: Part) => Part) =>
      Array.isArray(value)
        ? value.map((item) => defaults(item as Part))
        : defaults((value ?? {}) as Part);
    const axis = (item: Part) => ({
      ...item,
      axisLabel: { ...(item.axisLabel as Part), color: token.colorTextSecondary },
      axisLine: {
        ...(item.axisLine as Part),
        lineStyle: { ...((item.axisLine as Part)?.lineStyle as Part), color: token.colorBorder }
      },
      splitLine: {
        ...(item.splitLine as Part),
        lineStyle: { ...((item.splitLine as Part)?.lineStyle as Part), color: token.colorSplit }
      }
    });
    instance.current?.setOption(
      chartTypography(
        {
          ...option,
          backgroundColor: 'transparent',
          textStyle: {
            ...(option.textStyle as Part),
            color: token.colorText,
            fontFamily: token.fontFamily
          },
          ...(option.xAxis ? { xAxis: merge(option.xAxis, axis) } : {}),
          ...(option.yAxis ? { yAxis: merge(option.yAxis, axis) } : {}),
          ...(option.legend
            ? {
                legend: merge(option.legend, (item) => ({
                  ...item,
                  textStyle: { ...(item.textStyle as Part), color: token.colorTextSecondary }
                }))
              }
            : {}),
          tooltip: merge(option.tooltip, (item) => ({
            ...item,
            confine: true,
            backgroundColor: token.colorBgElevated,
            borderColor: token.colorBorderSecondary,
            textStyle: { ...(item.textStyle as Part), color: token.colorText }
          }))
        },
        token.fontSize,
        token.fontFamily
      ),
      true
    );
  }, [option, token]);
  return (
    <div
      ref={host}
      role="img"
      aria-label={ariaLabel}
      className={['keeco-chart-canvas', className].filter(Boolean).join(' ')}
      style={
        height === undefined
          ? undefined
          : ({ '--keeco-chart-height': `${height}px` } as CSSProperties)
      }
    />
  );
}
