import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigProvider, theme } from '../basic';
import { ChartCanvas } from './ChartCanvas';

const chart = vi.hoisted(() => ({
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  clear: vi.fn()
}));
const init = vi.hoisted(() => vi.fn(() => chart));
vi.mock('echarts/core', () => ({ init, use: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('updates theme without losing data, resizes with its container, and releases the chart', () => {
  let resized = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect = disconnect;
    }
  );
  const option = {
    xAxis: { type: 'category' },
    yAxis: {},
    series: [{ type: 'line', data: [2, 5] }]
  };
  const view = (dark: boolean) => (
    <ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
      <ChartCanvas ariaLabel="用量趋势" option={option} />
    </ConfigProvider>
  );
  const result = render(view(false));
  const light = chart.setOption.mock.lastCall?.[0];
  result.rerender(view(true));
  const dark = chart.setOption.mock.lastCall?.[0];
  expect(init).toHaveBeenCalledTimes(1);
  expect(dark.series).toEqual(option.series);
  expect(dark.xAxis.axisLabel.color).not.toBe(light.xAxis.axisLabel.color);
  expect(dark.tooltip.confine).toBe(true);
  resized();
  expect(chart.resize).toHaveBeenCalledWith({ width: 'auto', height: 'auto' });
  result.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(chart.dispose).toHaveBeenCalledOnce();
});

it('resizes chart text with typography preferences without changing data or compounding scale', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  const option = {
    xAxis: { axisLabel: { fontSize: 11 } },
    legend: { textStyle: { fontSize: 12 } },
    series: [{ type: 'line', data: [2, 5] }]
  };
  const view = (fontSize: number) => (
    <ConfigProvider theme={{ token: { fontSize, fontFamily: 'Songti SC' } }}>
      <ChartCanvas option={option} />
    </ConfigProvider>
  );
  const result = render(view(18));
  const large = chart.setOption.mock.lastCall?.[0];
  expect(large.xAxis.axisLabel.fontSize).toBeCloseTo((11 * 18) / 14);
  expect(large.legend.textStyle.fontSize).toBeCloseTo((12 * 18) / 14);
  expect(large.textStyle.fontFamily).toBe('Songti SC');
  expect(large.series[0].data).toBe(option.series[0].data);
  result.rerender(view(14));
  expect(chart.setOption.mock.lastCall?.[0].xAxis.axisLabel.fontSize).toBe(11);
  expect(option.xAxis.axisLabel.fontSize).toBe(11);
});
