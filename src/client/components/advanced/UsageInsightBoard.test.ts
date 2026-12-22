import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import {
  UsageInsightBoard,
  buildTrendTooltipRows,
  formatUsageBreakdownLabel,
  type UsageInsightBoardProps
} from './UsageInsightBoard';

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderBoard(props: UsageInsightBoardProps) {
  const router = createMemoryRouter(
    [{ path: '/', element: createElement(UsageInsightBoard, props) }],
    { initialEntries: ['/'] }
  );
  return render(createElement(RouterProvider, { router }));
}

describe('formatUsageBreakdownLabel', () => {
  it('keeps backend labels and only fills blanks', () => {
    expect(formatUsageBreakdownLabel('API 调用', 'api_agent')).toBe('API 调用');
    expect(formatUsageBreakdownLabel('数据分析智能体', 'agent-data')).toBe('数据分析智能体');
    expect(formatUsageBreakdownLabel('unknown', 'agent-data')).toBe('agent-data');
    expect(formatUsageBreakdownLabel('unknown', 'unknown', '未知模型')).toBe('未知模型');
    expect(formatUsageBreakdownLabel(undefined, undefined, '未知智能体')).toBe('未知智能体');
  });
});

describe('UsageInsightBoard', () => {
  it('uses the selected trend range to control metric card values', () => {
    renderBoard({
      subject: { scope: 'self', type: 'user', name: '张小明' },
      summary: {
        requestCount: 1280,
        promptTokens: 980000,
        completionTokens: 1370000,
        totalTokens: 2350000,
        cachedTokens: 0,
        implicitCacheHitTokens: 0,
        explicitCacheReadTokens: 0,
        explicitCacheCreateTokens: 0,
        costCents: 26800
      },
      trend: [
        {
          bucket: '2026-07-09T10:00:00.000Z',
          requestCount: 2,
          promptTokens: 1000,
          completionTokens: 1500,
          totalTokens: 2500,
          cachedTokens: 100,
          implicitCacheHitTokens: 80,
          explicitCacheReadTokens: 20,
          explicitCacheCreateTokens: 0,
          costCents: 250,
          successCount: 2,
          failureCount: 0
        },
        {
          bucket: '2026-07-09T11:00:00.000Z',
          requestCount: 3,
          promptTokens: 200,
          completionTokens: 300,
          totalTokens: 500,
          cachedTokens: 20,
          implicitCacheHitTokens: 10,
          explicitCacheReadTokens: 10,
          explicitCacheCreateTokens: 0,
          costCents: 50,
          successCount: 2,
          failureCount: 1
        }
      ],
      activeMetric: 'tokens',
      period: 'day',
      anchorDate: new Date('2026-07-09T00:00:00.000Z')
    });

    const metricGroup = screen.getByLabelText('用量指标');
    expect(within(metricGroup).getByRole('button', { name: /Token 用量\s*3,000/ })).toBeTruthy();
    expect(within(metricGroup).getByRole('button', { name: /费用\s*￥3\.00/ })).toBeTruthy();
    expect(within(metricGroup).getByRole('button', { name: /请求数\s*5 次/ })).toBeTruthy();
    expect(within(metricGroup).getByText('输入')).toBeTruthy();
    expect(within(metricGroup).getByText('1,200')).toBeTruthy();
    expect(within(metricGroup).getByText('输出')).toBeTruthy();
    expect(within(metricGroup).getByText('1,800')).toBeTruthy();
    expect(within(metricGroup).getByText('隐式缓存命中')).toBeTruthy();
    expect(within(metricGroup).getByText('90')).toBeTruthy();
    expect(within(metricGroup).getByText('显式缓存读取')).toBeTruthy();
    expect(within(metricGroup).getByText('30')).toBeTruthy();
    expect(within(metricGroup).queryByText('显式缓存创建')).toBeNull();
    expect(within(metricGroup).getByText('成功')).toBeTruthy();
    expect(within(metricGroup).getByText('4 次')).toBeTruthy();
    expect(within(metricGroup).getByText('失败')).toBeTruthy();
    expect(within(metricGroup).getByText('1 次')).toBeTruthy();
    expect(screen.getByLabelText('用量自然时间范围')).toBeTruthy();
    expect(screen.getByLabelText('选择统计时间')).toBeTruthy();
    expect(screen.queryByLabelText('选择自然月')).toBeNull();
    expect(screen.getByRole('button', { name: '导出用量洞察' })).toBeTruthy();
  });

  it('keeps metric cards bound to the selected range while trend is loading', () => {
    renderBoard({
      subject: { scope: 'self', type: 'user', name: '张小明' },
      summary: {
        requestCount: 1280,
        promptTokens: 980000,
        completionTokens: 1370000,
        totalTokens: 2350000,
        cachedTokens: 0,
        implicitCacheHitTokens: 0,
        explicitCacheReadTokens: 0,
        explicitCacheCreateTokens: 0,
        costCents: 26800
      },
      trend: [],
      isLoading: true,
      activeMetric: 'tokens',
      period: 'month',
      anchorDate: new Date('2026-07-01T00:00:00.000Z')
    });

    const metricGroup = screen.getByLabelText('用量指标');
    expect(
      within(metricGroup).getByRole('button', { name: /Token 用量\s*0(?![.\d])/ })
    ).toBeTruthy();
    expect(within(metricGroup).getByRole('button', { name: /费用\s*￥0\.00/ })).toBeTruthy();
    expect(within(metricGroup).getByRole('button', { name: /请求数\s*0 次/ })).toBeTruthy();
  });

  it('scopes trend tooltips to the selected metric', () => {
    const point = {
      bucket: '2026-07-02',
      requestCount: 1,
      promptTokens: 10000,
      completionTokens: 5000,
      totalTokens: 15000,
      cachedTokens: 100,
      implicitCacheHitTokens: 70,
      explicitCacheReadTokens: 20,
      explicitCacheCreateTokens: 10,
      costCents: 13,
      successCount: 1,
      failureCount: 0
    };

    expect(buildTrendTooltipRows(point, 'tokens')).toEqual([
      ['总量', '1.5万'],
      ['输入', '1万'],
      ['输出', '5,000'],
      ['隐式缓存命中', '70'],
      ['显式缓存读取', '20'],
      ['显式缓存创建', '10']
    ]);
    expect(buildTrendTooltipRows(point, 'cost')).toEqual([['费用', '￥0.13']]);
    expect(buildTrendTooltipRows(point, 'requests')).toEqual([
      ['请求', '1 次'],
      ['成功', '1 次'],
      ['失败', '0 次']
    ]);
  });

  it('shows request latency percentiles when the bucket reports them', () => {
    const point = {
      bucket: '2026-07-02',
      requestCount: 4,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreateTokens: 0,
      costCents: 0,
      successCount: 3,
      failureCount: 1,
      latencyP50Ms: 250,
      latencyP95Ms: 1200
    };
    expect(buildTrendTooltipRows(point, 'requests')).toEqual([
      ['请求', '4 次'],
      ['成功', '3 次'],
      ['失败', '1 次'],
      ['P50 延迟', '0.25 s'],
      ['P95 延迟', '1.2 s']
    ]);
  });
});
