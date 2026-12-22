import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { theme } from 'antd';
import { chartTypography } from './chartTypography';
import { compactRequestCount as formatCompactRequestCount } from './compact-request-count';
import { shiftCalendar } from './calendar-shift';
import { Alert, Button, DatePicker, Empty, Spin, Typography } from '@keeco/components/basic';
import enUSLocale from 'antd/locale/en_US';
import zhCNLocale from 'antd/locale/zh_CN';
import { BarChart, LineChart } from 'echarts/charts';
import { AriaComponent, GridComponent, TooltipComponent } from 'echarts/components';
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import type { Dayjs } from 'dayjs';
import { ChevronsLeft, ChevronsRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { UsageBillingPeriod, UsageQueryParams, UsageTrendPoint } from '../../shared/api';
import { EMPTY_CACHE_TOKEN_BUCKETS, sumCacheTokenBuckets } from '../../shared/cacheTokens';
import { formatCost, formatTokens } from '../../shared/format';
import { i18n, isLanguageCode, type LanguageCode } from '../../shared/i18n';
import { resolveThemeStyleRoot } from '../../shared/themeDom';
import { useThemeRevision } from '../basic/useThemeRevision';
import './UsageCallVolumeChart.css';

const { Text } = Typography;

use([AriaComponent, BarChart, GridComponent, LineChart, TooltipComponent, CanvasRenderer]);

export type UsageCallVolumeRange = 'day' | 'week' | 'month' | 'year' | 'billing';
export type UsageCallVolumePeriod = UsageCallVolumeRange;
export type UsageCallVolumeGranularity = 'hour' | 'day' | 'month';
export type UsageCallVolumeRangeGranularity = 'day-hour' | 'week-day' | 'month-day' | 'year-month';
export type UsageCallVolumeDimension = UsageCallVolumeRangeGranularity;
export type UsageCallVolumeMetric = NonNullable<UsageQueryParams['metric']>;
export type UsageNaturalPeriodHeatMetric = UsageCallVolumeMetric;

type NaturalPeriodCopy = {
  pickerAriaLabel: string;
  shortcutAriaLabel: string;
  shortcutTitle: string;
  currentPeriod: string;
  periodLabels: Record<UsageCallVolumePeriod, string>;
  periodDetails: Record<UsageCallVolumePeriod, string>;
};

interface NaturalPeriodHeatEntry {
  label: string;
  level: number;
  value: number;
}

export interface UsageCallVolumeChartProps {
  period: UsageCallVolumePeriod;
  anchorDate: Date;
  onPeriodChange: (value: UsageCallVolumePeriod) => void;
  onAnchorDateChange: (value: Date) => void;
  items: UsageTrendPoint[];
  isLoading?: boolean;
  error?: Error | string | null;
  onRetry?: () => void;
  chartType?: 'bar' | 'line';
  className?: string;
  height?: number;
  scopeLabel?: string;
  billingPeriod?: UsageBillingPeriod;
}

export interface UsageCallVolumeDrilldown {
  period: UsageCallVolumePeriod;
  anchorDate: Date;
}

type UsageCallVolumePeriodOption = {
  label: string;
  value: UsageCallVolumePeriod;
  dimension: UsageCallVolumeRangeGranularity;
  picker: 'date' | 'week' | 'month' | 'year';
  description: string;
};

export const USAGE_CALL_VOLUME_PERIOD_OPTIONS: UsageCallVolumePeriodOption[] = [
  {
    get label() {
      return interfaceCopy('自然日');
    },
    value: 'day',
    dimension: 'day-hour',
    picker: 'date',
    description: '按自然日查询，按小时展示'
  },
  {
    get label() {
      return interfaceCopy('自然周');
    },
    value: 'week',
    dimension: 'week-day',
    picker: 'week',
    description: '按自然周查询，按天展示'
  },
  {
    get label() {
      return interfaceCopy('自然月');
    },
    value: 'month',
    dimension: 'month-day',
    picker: 'month',
    description: '按自然月查询，按天展示'
  },
  {
    get label() {
      return interfaceCopy('自然年');
    },
    value: 'year',
    dimension: 'year-month',
    picker: 'year',
    description: '按自然年查询，按月展示'
  }
];

const BILLING_CYCLE_PERIOD_OPTION: UsageCallVolumePeriodOption = {
  get label() {
    return interfaceCopy('最近结算周期');
  },
  value: 'billing',
  dimension: 'month-day',
  picker: 'date',
  description: '按租户结算周期查询，按天展示'
};

function usageCallVolumePeriodOptions(includeBilling: boolean): UsageCallVolumePeriodOption[] {
  return includeBilling
    ? [...USAGE_CALL_VOLUME_PERIOD_OPTIONS, BILLING_CYCLE_PERIOD_OPTION]
    : USAGE_CALL_VOLUME_PERIOD_OPTIONS;
}

export const USAGE_CALL_VOLUME_OPTIONS: Array<{
  label: string;
  value: UsageCallVolumeRangeGranularity;
  range: UsageCallVolumeRange;
  granularity: UsageCallVolumeGranularity;
  description: string;
}> = [
  {
    get label() {
      return interfaceCopy('自然日');
    },
    value: 'day-hour',
    range: 'day',
    granularity: 'hour',
    description: '按自然日查询，按小时展示'
  },
  {
    get label() {
      return interfaceCopy('自然周');
    },
    value: 'week-day',
    range: 'week',
    granularity: 'day',
    description: '按自然周查询，按天展示'
  },
  {
    get label() {
      return interfaceCopy('自然月');
    },
    value: 'month-day',
    range: 'month',
    granularity: 'day',
    description: '按自然月查询，按天展示'
  },
  {
    get label() {
      return interfaceCopy('自然年');
    },
    value: 'year-month',
    range: 'year',
    granularity: 'month',
    description: '按自然年查询，按月展示'
  }
];

export function UsageCallVolumeChart({
  period,
  anchorDate,
  onPeriodChange,
  onAnchorDateChange,
  items,
  isLoading = false,
  error,
  onRetry,
  chartType = 'bar',
  className,
  height = 286,
  scopeLabel = '当前范围',
  billingPeriod
}: UsageCallVolumeChartProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const themeRevision = useThemeRevision();
  const dimension = usageCallVolumeDimension(period);
  const isDrilldownEnabled = period !== 'day';
  const handlePointClick = useCallback(
    (point: UsageTrendPoint) => {
      const next = drilldownUsageCallVolumePeriod(period, point.bucket);
      if (!next) return;
      onPeriodChange(next.period);
      onAnchorDateChange(next.anchorDate);
    },
    [onAnchorDateChange, onPeriodChange, period]
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const palette = usageChartPalette();
    const values = items.map((item) => item.requestCount);
    return {
      aria: {
        enabled: true,
        label: { description: `${scopeLabel}调用量趋势图。` }
      },
      color: [palette.blue],
      grid: { left: 46, right: 24, top: 20, bottom: 36 },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: chartType === 'bar' ? 'shadow' : 'line' },
        formatter: (params: unknown) => {
          const index = Array.isArray(params) ? Number(params[0]?.dataIndex ?? 0) : 0;
          const point = items[index];
          if (!point) return '';
          return tooltipMarkup(formatUsageCallVolumeBucket(point.bucket, dimension), [
            ['调用量', formatRequestCount(point.requestCount)],
            ['成功', formatRequestCount(point.successCount)],
            ['失败', formatRequestCount(point.failureCount)]
          ]);
        }
      },
      xAxis: {
        type: 'category',
        data: items.map((item) => formatUsageCallVolumeBucket(item.bucket, dimension)),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.muted, fontSize: 11, hideOverlap: true }
      },
      yAxis: {
        type: 'value',
        axisLabel: {
          color: palette.muted,
          formatter: (count: number) => formatCompactRequestCount(count)
        },
        splitLine: { lineStyle: { color: palette.split } }
      },
      series: [
        {
          name: '调用量',
          type: chartType,
          smooth: chartType === 'line',
          symbolSize: chartType === 'line' ? 6 : 0,
          barMaxWidth: 28,
          lineStyle: chartType === 'line' ? { width: 2 } : undefined,
          areaStyle: chartType === 'line' ? { opacity: 0.08 } : undefined,
          itemStyle: chartType === 'bar' ? { borderRadius: [6, 6, 0, 0] } : undefined,
          data: values
        }
      ]
    };
  }, [chartType, dimension, items, scopeLabel, themeRevision]);

  return (
    <div
      className={`usage-call-volume-chart${className ? ` ${className}` : ''}`}
      style={{ '--usage-call-volume-height': `${height}px` } as CSSProperties}
    >
      <div
        className="usage-call-volume-chart-toolbar"
        aria-label={interfaceCopy('调用量自然时间范围')}
      >
        <UsageNaturalPeriodControl
          anchorDate={anchorDate}
          billingPeriod={billingPeriod}
          period={period}
          onAnchorDateChange={onAnchorDateChange}
          onPeriodChange={onPeriodChange}
        />
      </div>
      {isLoading ? (
        <div className="usage-call-volume-chart-state">
          <Spin size="small" />
          <strong>{interfaceCopy('正在加载调用量')}</strong>
        </div>
      ) : error ? (
        <div className="usage-call-volume-chart-state">
          <Alert
            showIcon
            type="error"
            title={interfaceCopy('调用量加载失败')}
            description={normalizeChartError(error)}
            action={
              onRetry ? (
                <Button size="small" onClick={onRetry}>
                  {interfaceCopy('重试')}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : !items.some((item) => item.requestCount > 0) ? (
        <div className="usage-call-volume-chart-state">
          <Empty
            description={
              <Text type="secondary" className="usage-call-volume-chart-empty-text">
                {interfaceCopy('暂无调用量趋势')}
              </Text>
            }
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        </div>
      ) : hasCanvas2DContext() ? (
        <UsageEChart
          ariaLabel={`${scopeLabel}调用量趋势图`}
          items={items}
          option={option}
          onPointClick={isDrilldownEnabled ? handlePointClick : undefined}
        />
      ) : (
        <UsageCallVolumeFallback
          ariaLabel={`${scopeLabel}调用量趋势图`}
          items={items}
          dimension={dimension}
          onPointClick={isDrilldownEnabled ? handlePointClick : undefined}
        />
      )}
    </div>
  );
}

export function UsageNaturalPeriodControl({
  period,
  anchorDate,
  billingPeriod,
  onPeriodChange,
  onAnchorDateChange,
  variant = 'picker',
  heatMetric = 'requests',
  heatTrend,
  className
}: {
  period: UsageCallVolumePeriod;
  anchorDate: Date;
  billingPeriod?: UsageBillingPeriod;
  onPeriodChange: (value: UsageCallVolumePeriod) => void;
  onAnchorDateChange: (value: Date) => void;
  variant?: 'picker' | 'panel' | 'toolbar';
  heatMetric?: UsageNaturalPeriodHeatMetric;
  heatTrend?: UsageTrendPoint[];
  className?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const option = usageCallVolumePeriodOption(period);
  const language = currentLanguage();
  const pickerValue = (Number.isNaN(anchorDate.getTime()) ? dayjs() : dayjs(anchorDate)).locale(
    dayjsLocaleName(language)
  );
  const copy = naturalPeriodCopy(language);
  const periodOptions = usageCallVolumePeriodOptions(
    Boolean(billingPeriod) || period === 'billing'
  );
  const [pickerOpen, setPickerOpen] = useState(false);

  const closePicker = useCallback(() => setPickerOpen(false), []);
  const handleAnchorDateChange = useCallback(
    (value: Date) => {
      onAnchorDateChange(value);
      closePicker();
    },
    [closePicker, onAnchorDateChange]
  );
  const handlePeriodChange = useCallback(
    (value: UsageCallVolumePeriod) => {
      onPeriodChange(value);
      // Switching day/week/month/year keeps the panel open so the user can pick a date.
      // Only close when the selection itself is complete (date change).
      if (value === 'billing') closePicker();
    },
    [closePicker, onPeriodChange]
  );

  if (variant === 'panel') {
    return (
      <div
        aria-label={interfaceCopy('用量自然时间范围')}
        className={`usage-natural-period-control usage-natural-period-control-inline${
          className ? ` ${className}` : ''
        }`}
      >
        <NaturalPeriodPanel
          anchorDate={pickerValue.toDate()}
          billingPeriod={billingPeriod}
          copy={copy}
          heatMetric={heatMetric}
          heatTrend={heatTrend}
          language={language}
          period={period}
          periodOptions={periodOptions}
          onAnchorDateChange={onAnchorDateChange}
          onPeriodChange={onPeriodChange}
        />
      </div>
    );
  }

  if (variant === 'toolbar') {
    return (
      <div
        aria-label={interfaceCopy('用量自然时间范围')}
        className={`usage-natural-period-control usage-natural-period-control-toolbar${
          className ? ` ${className}` : ''
        }`}
      >
        <div
          className="usage-natural-period-toolbar-segments tm-option-tags"
          role="group"
          aria-label={copy.shortcutAriaLabel}
        >
          {periodOptions.map((item) => (
            <button
              aria-pressed={item.value === period}
              className="usage-natural-period-toolbar-segment"
              key={item.value}
              onClick={() => onPeriodChange(item.value)}
              type="button"
            >
              {copy.periodLabels[item.value]}
            </button>
          ))}
        </div>
        {period === 'billing' ? (
          <span className="usage-natural-period-toolbar-billing">
            {formatBillingPeriodRange(billingPeriod)}
          </span>
        ) : (
          <>
            <div className="usage-natural-period-toolbar-picker">
              <button
                aria-label={interfaceCopy('上一个{{v0}}', { v0: copy.periodLabels[period] })}
                className="usage-natural-period-toolbar-nav"
                type="button"
                onClick={() =>
                  onAnchorDateChange(shiftNaturalPeriod(period, pickerValue.toDate(), -1))
                }
              >
                ‹
              </button>
              <DatePicker
                allowClear={false}
                aria-label={copy.pickerAriaLabel}
                className="usage-natural-period-picker usage-natural-period-toolbar-date"
                format={datePickerFormat(period, language)}
                inputReadOnly
                locale={datePickerLocale(language)}
                open={pickerOpen}
                onOpenChange={setPickerOpen}
                panelRender={(originPanel) => (
                  <div className="usage-natural-period-panel">
                    <NaturalPeriodShortcuts
                      copy={copy}
                      period={period}
                      periodOptions={periodOptions}
                      onAnchorDateChange={handleAnchorDateChange}
                      onPeriodChange={handlePeriodChange}
                    />
                    <div className="usage-natural-period-calendar">{originPanel}</div>
                  </div>
                )}
                picker={option.picker}
                size="large"
                value={pickerValue}
                onChange={(next) => {
                  if (next) handleAnchorDateChange(next.toDate());
                }}
              />
              <button
                aria-label={interfaceCopy('下一个{{v0}}', { v0: copy.periodLabels[period] })}
                className="usage-natural-period-toolbar-nav"
                type="button"
                onClick={() =>
                  onAnchorDateChange(shiftNaturalPeriod(period, pickerValue.toDate(), 1))
                }
              >
                ›
              </button>
            </div>
            <Button
              className="usage-natural-period-toolbar-current"
              size="middle"
              type="link"
              onClick={() => onAnchorDateChange(new Date())}
            >
              {copy.currentPeriod}
            </Button>
          </>
        )}
      </div>
    );
  }

  if (period === 'billing') {
    return (
      <div
        aria-label={interfaceCopy('用量结算周期')}
        className={`usage-natural-period-control${className ? ` ${className}` : ''}`}
      >
        <button
          className="usage-natural-period-picker usage-natural-period-billing-picker"
          type="button"
          onClick={() => setPickerOpen((open) => !open)}
        >
          {formatBillingPeriodRange(billingPeriod)}
        </button>
        {pickerOpen ? (
          <NaturalPeriodShortcuts
            copy={copy}
            period={period}
            periodOptions={periodOptions}
            onAnchorDateChange={handleAnchorDateChange}
            onPeriodChange={handlePeriodChange}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div
      aria-label={interfaceCopy('用量自然时间范围')}
      className={`usage-natural-period-control${className ? ` ${className}` : ''}`}
    >
      <DatePicker
        allowClear={false}
        aria-label={copy.pickerAriaLabel}
        className="usage-natural-period-picker"
        format={datePickerFormat(period, language)}
        inputReadOnly
        locale={datePickerLocale(language)}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        panelRender={(originPanel) => (
          <div className="usage-natural-period-panel">
            <NaturalPeriodShortcuts
              copy={copy}
              period={period}
              periodOptions={periodOptions}
              onAnchorDateChange={handleAnchorDateChange}
              onPeriodChange={handlePeriodChange}
            />
            <div className="usage-natural-period-calendar">{originPanel}</div>
          </div>
        )}
        picker={option.picker}
        size="small"
        value={pickerValue}
        onChange={(next) => {
          if (next) handleAnchorDateChange(next.toDate());
        }}
      />
    </div>
  );
}

function NaturalPeriodPanel({
  anchorDate,
  billingPeriod,
  copy,
  heatMetric,
  heatTrend,
  language,
  period,
  periodOptions,
  onAnchorDateChange,
  onPeriodChange
}: {
  anchorDate: Date;
  billingPeriod?: UsageBillingPeriod;
  copy: NaturalPeriodCopy;
  heatMetric: UsageNaturalPeriodHeatMetric;
  heatTrend?: UsageTrendPoint[];
  language: LanguageCode;
  period: UsageCallVolumePeriod;
  periodOptions: UsageCallVolumePeriodOption[];
  onAnchorDateChange: (value: Date) => void;
  onPeriodChange: (value: UsageCallVolumePeriod) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const heatGranularity: 'day' | 'month' | 'year' =
    period === 'year' ? 'year' : period === 'month' ? 'month' : 'day';
  const heatMap = useMemo(
    () => buildNaturalPeriodHeatMap(heatTrend ?? [], heatMetric, heatGranularity),
    [heatGranularity, heatMetric, heatTrend]
  );

  return (
    <div
      className="usage-natural-period-panel usage-natural-period-panel-inline"
      style={
        {
          '--usage-natural-period-heat-color': naturalPeriodHeatColor(heatMetric)
        } as CSSProperties
      }
    >
      <NaturalPeriodShortcuts
        copy={copy}
        period={period}
        periodOptions={periodOptions}
        onAnchorDateChange={onAnchorDateChange}
        onPeriodChange={onPeriodChange}
      />
      <div className="usage-natural-period-calendar usage-natural-period-calendar-inline">
        {period === 'billing' ? (
          <BillingPeriodPanel billingPeriod={billingPeriod} />
        ) : period === 'month' ? (
          <NaturalMonthPanel
            anchorDate={anchorDate}
            heatMap={heatMap}
            heatMetric={heatMetric}
            onAnchorDateChange={onAnchorDateChange}
          />
        ) : period === 'year' ? (
          <NaturalYearPanel
            anchorDate={anchorDate}
            heatMap={heatMap}
            heatMetric={heatMetric}
            onAnchorDateChange={onAnchorDateChange}
          />
        ) : (
          <NaturalDayPanel
            anchorDate={anchorDate}
            heatMap={heatMap}
            heatMetric={heatMetric}
            language={language}
            period={period}
            onAnchorDateChange={onAnchorDateChange}
          />
        )}
      </div>
    </div>
  );
}

function NaturalPeriodShortcuts({
  copy,
  period,
  periodOptions,
  onAnchorDateChange,
  onPeriodChange
}: {
  copy: NaturalPeriodCopy;
  period: UsageCallVolumePeriod;
  periodOptions: UsageCallVolumePeriodOption[];
  onAnchorDateChange: (value: Date) => void;
  onPeriodChange: (value: UsageCallVolumePeriod) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <aside className="usage-natural-period-shortcuts" aria-label={copy.shortcutAriaLabel}>
      <strong>{copy.shortcutTitle}</strong>
      <div className="usage-natural-period-shortcut-options tm-option-tags">
        {periodOptions.map((item) => (
          <button
            aria-pressed={item.value === period}
            className="usage-natural-period-shortcut"
            key={item.value}
            onClick={() => onPeriodChange(item.value)}
            type="button"
          >
            <span>{copy.periodLabels[item.value]}</span>
            <small>{copy.periodDetails[item.value]}</small>
          </button>
        ))}
      </div>
      {period === 'billing' ? null : (
        <Button
          className="usage-natural-period-current"
          size="small"
          type="text"
          onClick={() => onAnchorDateChange(new Date())}
        >
          {copy.currentPeriod}
        </Button>
      )}
    </aside>
  );
}

function BillingPeriodPanel({ billingPeriod }: { billingPeriod?: UsageBillingPeriod }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="usage-natural-period-billing-panel" aria-label={interfaceCopy('最近结算周期')}>
      <span>{interfaceCopy('最近结算周期')}</span>
      <strong>{formatBillingPeriodRange(billingPeriod)}</strong>
      <small>
        {billingPeriod
          ? interfaceCopy('每月 {{v0}} 日开始；例如 6 日的周期为上月 6 日至本月 5 日。', {
              v0: billingPeriod.cycleDay
            })
          : interfaceCopy('正在获取租户结算周期。')}
      </small>
    </div>
  );
}

function NaturalMonthPanel({
  anchorDate,
  heatMap,
  heatMetric,
  onAnchorDateChange
}: {
  anchorDate: Date;
  heatMap: Map<string, NaturalPeriodHeatEntry>;
  heatMetric: UsageNaturalPeriodHeatMetric;
  onAnchorDateChange: (value: Date) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const year = anchorDate.getFullYear();

  return (
    <div className="usage-natural-period-inline-panel" aria-label={interfaceCopy('选择自然月')}>
      <NaturalPanelHeader
        nextLabel="下一年"
        previousLabel="上一年"
        title={interfaceCopy('{{v0}}年', { v0: year })}
        onNext={() => onAnchorDateChange(addYears(anchorDate, 1))}
        onPrevious={() => onAnchorDateChange(addYears(anchorDate, -1))}
      />
      <div className="usage-natural-period-month-grid">
        {Array.from({ length: 12 }, (_, index) => {
          const date = new Date(year, index, 1);
          const heat = heatMap.get(monthKey(date));
          return (
            <button
              aria-pressed={anchorDate.getMonth() === index}
              className={`usage-natural-period-month-cell${heatClassName(heat)}`}
              key={index}
              title={heatTitle(`${index + 1}月`, heatMetric, heat)}
              type="button"
              onClick={() => onAnchorDateChange(date)}
            >
              <span>
                {index + 1}
                {interfaceCopy('月')}
              </span>
              {heat ? <span className="usage-natural-period-heat-mark" aria-hidden /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NaturalYearPanel({
  anchorDate,
  heatMap,
  heatMetric,
  onAnchorDateChange
}: {
  anchorDate: Date;
  heatMap: Map<string, NaturalPeriodHeatEntry>;
  heatMetric: UsageNaturalPeriodHeatMetric;
  onAnchorDateChange: (value: Date) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const selectedYear = anchorDate.getFullYear();
  const startYear = selectedYear - 5;
  const years = Array.from({ length: 12 }, (_, index) => startYear + index);

  return (
    <div className="usage-natural-period-inline-panel" aria-label={interfaceCopy('选择自然年')}>
      <NaturalPanelHeader
        nextLabel="后 12 年"
        previousLabel="前 12 年"
        title={interfaceCopy('{{v0}}年 - {{v1}}年', { v0: years[0], v1: years[years.length - 1] })}
        onNext={() => onAnchorDateChange(addYears(anchorDate, 12))}
        onPrevious={() => onAnchorDateChange(addYears(anchorDate, -12))}
      />
      <div className="usage-natural-period-year-grid">
        {years.map((year) => {
          const date = new Date(year, 0, 1);
          const heat = heatMap.get(yearKey(date));
          return (
            <button
              aria-pressed={year === selectedYear}
              className={`usage-natural-period-year-cell${heatClassName(heat)}`}
              key={year}
              title={heatTitle(`${year}年`, heatMetric, heat)}
              type="button"
              onClick={() => onAnchorDateChange(date)}
            >
              <span>
                {year}
                {interfaceCopy('年')}
              </span>
              {heat ? <span className="usage-natural-period-heat-mark" aria-hidden /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NaturalDayPanel({
  anchorDate,
  heatMap,
  heatMetric,
  language,
  period,
  onAnchorDateChange
}: {
  anchorDate: Date;
  heatMap: Map<string, NaturalPeriodHeatEntry>;
  heatMetric: UsageNaturalPeriodHeatMetric;
  language: LanguageCode;
  period: Extract<UsageCallVolumePeriod, 'day' | 'week'>;
  onAnchorDateChange: (value: Date) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const monthStart = startOfLocalMonth(anchorDate);
  const monthEnd = addDays(addMonths(monthStart, 1), -1);
  const gridStart = startOfLocalWeek(monthStart);
  const gridEnd = addDays(startOfLocalWeek(monthEnd), 6);
  const selectedWeekStart = startOfLocalWeek(anchorDate);
  const dates: Date[] = [];

  for (let cursor = gridStart; cursor <= gridEnd; cursor = addDays(cursor, 1)) {
    dates.push(cursor);
  }

  return (
    <div
      className="usage-natural-period-inline-panel usage-natural-period-inline-day-panel"
      aria-label={period === 'week' ? interfaceCopy('选择自然周') : interfaceCopy('选择自然日')}
    >
      <NaturalPanelHeader
        nextLabel="下一月"
        previousLabel="上一月"
        title={interfaceCopy('{{v0}}年{{v1}}月', {
          v0: anchorDate.getFullYear(),
          v1: anchorDate.getMonth() + 1
        })}
        onNext={() => onAnchorDateChange(addMonths(anchorDate, 1))}
        onPrevious={() => onAnchorDateChange(addMonths(anchorDate, -1))}
      />
      <div className="usage-natural-period-weekday-row" aria-hidden="true">
        {weekdayLabels(language).map((label) => (
          <span key={label}>{label}</span>
        ))}
      </div>
      <div className="usage-natural-period-day-grid">
        {dates.map((date) => {
          const outside = date.getMonth() !== anchorDate.getMonth();
          const selectedDay = sameLocalDay(date, anchorDate);
          const selectedWeek =
            period === 'week' && date >= selectedWeekStart && date <= addDays(selectedWeekStart, 6);
          const heat = heatMap.get(dateKey(date));
          return (
            <button
              aria-pressed={period === 'week' ? selectedWeek : selectedDay}
              className={`usage-natural-period-day-cell${
                outside ? ' usage-natural-period-day-cell-outside' : ''
              }${selectedWeek ? ' usage-natural-period-day-cell-week-selected' : ''}${heatClassName(
                heat
              )}`}
              key={dateKey(date)}
              title={heatTitle(`${date.getMonth() + 1}月${date.getDate()}日`, heatMetric, heat)}
              type="button"
              onClick={() => onAnchorDateChange(date)}
            >
              <span>{date.getDate()}</span>
              {heat ? <span className="usage-natural-period-heat-mark" aria-hidden /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NaturalPanelHeader({
  nextLabel,
  previousLabel,
  title,
  onNext,
  onPrevious
}: {
  nextLabel: string;
  previousLabel: string;
  title: string;
  onNext: () => void;
  onPrevious: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="usage-natural-period-inline-header">
      <button aria-label={previousLabel} type="button" onClick={onPrevious}>
        <ChevronsLeft size={18} aria-hidden />
      </button>
      <strong>{title}</strong>
      <button aria-label={nextLabel} type="button" onClick={onNext}>
        <ChevronsRight size={18} aria-hidden />
      </button>
    </div>
  );
}

export function buildUsageCallVolumeQueryParams(
  selection: UsageCallVolumePeriod | UsageCallVolumeRangeGranularity,
  anchorDate = new Date(),
  metric?: UsageCallVolumeMetric,
  sections = 'trend_basic'
): UsageQueryParams {
  const period = normalizeUsageCallVolumePeriod(selection);
  if (period === 'billing') {
    return {
      period: 'billing',
      interval: 'day',
      sections,
      ...(metric ? { metric } : {})
    };
  }
  const dimension = usageCallVolumeDimension(period);
  const range = usageCallVolumeRange(period, anchorDate);
  const granularity = usageCallVolumeGranularity(dimension);
  return {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    interval: granularity === 'hour' ? 'hour' : 'day',
    sections,
    ...(metric ? { metric } : {})
  };
}

export function normalizeUsageCallVolumeTrend(
  items: UsageTrendPoint[] | undefined,
  selection: UsageCallVolumePeriod | UsageCallVolumeRangeGranularity,
  anchorDate = new Date(),
  billingPeriod?: UsageBillingPeriod
): UsageTrendPoint[] {
  const period = normalizeUsageCallVolumePeriod(selection);
  const dimension = usageCallVolumeDimension(period);
  const aggregated = aggregateTrendPoints(items ?? [], dimension, period === 'billing');
  if (period === 'billing' && !billingPeriod) {
    return [...aggregated.values()].sort((left, right) => left.bucket.localeCompare(right.bucket));
  }
  const range = usageCallVolumeRange(period, anchorDate, billingPeriod);
  const output: UsageTrendPoint[] = [];

  if (dimension === 'day-hour') {
    for (let cursor = range.from; cursor < range.to; cursor = addHours(cursor, 1)) {
      output.push(aggregated.get(trendKey(cursor, dimension)) ?? emptyTrendPoint(cursor));
    }
    return output;
  }

  if (dimension === 'year-month') {
    for (let cursor = range.from; cursor < range.to; cursor = addMonths(cursor, 1)) {
      output.push(aggregated.get(trendKey(cursor, dimension)) ?? emptyTrendPoint(cursor));
    }
    return output;
  }

  for (let cursor = range.from; cursor < range.to; cursor = addDays(cursor, 1)) {
    output.push(aggregated.get(trendKey(cursor, dimension)) ?? emptyTrendPoint(cursor));
  }
  return output;
}

export function drilldownUsageCallVolumePeriod(
  selection: UsageCallVolumePeriod | UsageCallVolumeRangeGranularity,
  bucket: string
): UsageCallVolumeDrilldown | null {
  const period = normalizeUsageCallVolumePeriod(selection);
  const bucketDate = new Date(bucket);
  if (Number.isNaN(bucketDate.getTime())) return null;

  if (period === 'week' || period === 'month' || period === 'billing') {
    return { period: 'day', anchorDate: startOfLocalDay(bucketDate) };
  }

  if (period === 'year') {
    return { period: 'month', anchorDate: startOfLocalMonth(bucketDate) };
  }

  return null;
}

function UsageEChart({
  ariaLabel,
  items,
  option,
  onPointClick
}: {
  ariaLabel: string;
  items: UsageTrendPoint[];
  option: EChartsCoreOption;
  onPointClick?: (point: UsageTrendPoint) => void;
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
    if (!chart || !onPointClick) return undefined;

    const handleClick = (params: { dataIndex?: unknown }) => {
      const index = Number(params.dataIndex);
      const point = Number.isInteger(index) ? items[index] : undefined;
      if (point) onPointClick(point);
    };

    chart.on('click', handleClick);
    return () => {
      chart.off('click', handleClick);
    };
  }, [items, onPointClick]);

  return (
    <div
      aria-label={ariaLabel}
      className={`usage-call-volume-chart-canvas${
        onPointClick ? ' usage-call-volume-chart-canvas-clickable' : ''
      }`}
      ref={containerRef}
      role="img"
    />
  );
}

function UsageCallVolumeFallback({
  ariaLabel,
  items,
  dimension,
  onPointClick
}: {
  ariaLabel: string;
  items: UsageTrendPoint[];
  dimension: UsageCallVolumeRangeGranularity;
  onPointClick?: (point: UsageTrendPoint) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const isInteractive = Boolean(onPointClick);

  return (
    <div
      aria-label={ariaLabel}
      className="usage-call-volume-chart-fallback"
      role={isInteractive ? 'group' : 'img'}
    >
      {items.map((item) => {
        const content = (
          <>
            <Text strong>{formatUsageCallVolumeBucket(item.bucket, dimension)}</Text>
            <Text>{formatRequestCount(item.requestCount)}</Text>
            <Text type="secondary">
              {interfaceCopy('失败 ')}
              {formatRequestCount(item.failureCount)}
            </Text>
          </>
        );

        if (isInteractive) {
          return (
            <button
              className="usage-call-volume-chart-fallback-row usage-call-volume-chart-fallback-row-clickable"
              key={item.bucket}
              onClick={() => onPointClick?.(item)}
              type="button"
            >
              {content}
            </button>
          );
        }

        return (
          <div className="usage-call-volume-chart-fallback-row" key={item.bucket}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

export function usageCallVolumeDimension(
  selection: UsageCallVolumePeriod | UsageCallVolumeRangeGranularity
): UsageCallVolumeRangeGranularity {
  if (
    selection === 'day-hour' ||
    selection === 'week-day' ||
    selection === 'month-day' ||
    selection === 'year-month'
  ) {
    return selection;
  }
  return usageCallVolumePeriodOption(selection).dimension;
}

function normalizeUsageCallVolumePeriod(
  selection: UsageCallVolumePeriod | UsageCallVolumeRangeGranularity
): UsageCallVolumePeriod {
  if (selection === 'day-hour') return 'day';
  if (selection === 'week-day') return 'week';
  if (selection === 'year-month') return 'year';
  if (selection === 'month-day') return 'month';
  return selection;
}

function usageCallVolumePeriodOption(period: UsageCallVolumePeriod) {
  if (period === 'billing') return BILLING_CYCLE_PERIOD_OPTION;
  return (
    USAGE_CALL_VOLUME_PERIOD_OPTIONS.find((option) => option.value === period) ??
    USAGE_CALL_VOLUME_PERIOD_OPTIONS[2]
  );
}

function usageCallVolumeRange(
  period: UsageCallVolumePeriod,
  anchorDate: Date,
  billingPeriod?: UsageBillingPeriod
) {
  switch (period) {
    case 'day': {
      const from = startOfLocalDay(anchorDate);
      return { from, to: addDays(from, 1) };
    }
    case 'week': {
      const from = startOfLocalWeek(anchorDate);
      return { from, to: addDays(from, 7) };
    }
    case 'year': {
      const from = startOfLocalYear(anchorDate);
      return { from, to: addMonths(from, 12) };
    }
    case 'billing': {
      const from = localDateFromISO(billingPeriod?.start);
      const to = localDateFromISO(billingPeriod?.end);
      if (from && to && from < to) return { from, to };
      const fallback = startOfLocalMonth(anchorDate);
      return { from: fallback, to: addMonths(fallback, 1) };
    }
    case 'month':
    default: {
      const from = startOfLocalMonth(anchorDate);
      return { from, to: addMonths(from, 1) };
    }
  }
}

function usageCallVolumeGranularity(
  dimension: UsageCallVolumeRangeGranularity
): UsageCallVolumeGranularity {
  return (
    USAGE_CALL_VOLUME_OPTIONS.find((option) => option.value === dimension)?.granularity ?? 'day'
  );
}

function aggregateTrendPoints(
  items: UsageTrendPoint[],
  dimension: UsageCallVolumeRangeGranularity,
  useBillingTimeZone = false
) {
  const map = new Map<string, UsageTrendPoint>();
  items.forEach((item) => {
    const parsedDate = new Date(item.bucket);
    if (Number.isNaN(parsedDate.getTime())) return;
    const date = useBillingTimeZone ? billingBusinessCalendarDate(parsedDate) : parsedDate;
    const key = trendKey(date, dimension);
    const current = map.get(key);
    if (!current) {
      map.set(key, {
        ...item,
        bucket: bucketStart(date, dimension).toISOString()
      });
      return;
    }
    current.requestCount += item.requestCount;
    current.promptTokens += item.promptTokens;
    current.completionTokens += item.completionTokens;
    current.totalTokens += item.totalTokens;
    Object.assign(current, sumCacheTokenBuckets(current, item));
    current.costCents += item.costCents;
    current.successCount += item.successCount;
    current.failureCount += item.failureCount;
  });
  return map;
}

function billingBusinessCalendarDate(date: Date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return new Date(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    shifted.getUTCHours()
  );
}

function bucketStart(date: Date, dimension: UsageCallVolumeRangeGranularity) {
  if (dimension === 'day-hour') {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours());
  }
  if (dimension === 'year-month') {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }
  return startOfLocalDay(date);
}

function trendKey(date: Date, dimension: UsageCallVolumeRangeGranularity) {
  const bucket = bucketStart(date, dimension);
  if (dimension === 'day-hour') {
    return `${dateKey(bucket)}-${String(bucket.getHours()).padStart(2, '0')}`;
  }
  if (dimension === 'year-month') {
    return `${bucket.getFullYear()}-${String(bucket.getMonth() + 1).padStart(2, '0')}`;
  }
  return dateKey(bucket);
}

function emptyTrendPoint(date: Date): UsageTrendPoint {
  return {
    bucket: date.toISOString(),
    requestCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    ...EMPTY_CACHE_TOKEN_BUCKETS,
    costCents: 0,
    successCount: 0,
    failureCount: 0
  };
}

export function formatUsageCallVolumeBucket(
  value: string,
  dimension: UsageCallVolumeRangeGranularity
) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (dimension === 'day-hour') return `${String(date.getHours()).padStart(2, '0')}:00`;
  if (dimension === 'week-day') return `${weekdayLabel(date)} ${formatMonthDay(date)}`;
  if (dimension === 'year-month') return `${date.getMonth() + 1}月`;
  return formatMonthDay(date);
}

function buildNaturalPeriodHeatMap(
  trend: UsageTrendPoint[],
  metric: UsageNaturalPeriodHeatMetric,
  granularity: 'day' | 'month' | 'year'
) {
  const values = new Map<string, number>();

  for (const point of trend) {
    const date = new Date(point.bucket);
    if (Number.isNaN(date.getTime())) continue;
    const key =
      granularity === 'year'
        ? yearKey(date)
        : granularity === 'month'
          ? monthKey(date)
          : dateKey(date);
    values.set(key, (values.get(key) ?? 0) + naturalPeriodHeatValue(point, metric));
  }

  const max = Math.max(...values.values(), 0);
  const entries = new Map<string, NaturalPeriodHeatEntry>();
  for (const [key, value] of values) {
    if (value <= 0) continue;
    entries.set(key, {
      value,
      label: formatNaturalPeriodHeatValue(value, metric),
      level: heatLevel(value, max)
    });
  }
  return entries;
}

function naturalPeriodHeatValue(point: UsageTrendPoint, metric: UsageNaturalPeriodHeatMetric) {
  if (metric === 'tokens') return point.totalTokens;
  if (metric === 'cost') return point.costCents;
  return point.requestCount;
}

function formatNaturalPeriodHeatValue(value: number, metric: UsageNaturalPeriodHeatMetric) {
  if (metric === 'tokens') return formatTokens(value);
  if (metric === 'cost') return formatCost(value);
  return formatRequestCount(value);
}

function heatLevel(value: number, max: number) {
  if (value <= 0 || max <= 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil((value / max) * 4)));
}

function heatClassName(heat?: NaturalPeriodHeatEntry) {
  return heat ? ` usage-natural-period-heat-level-${heat.level}` : '';
}

function heatTitle(
  title: string,
  metric: UsageNaturalPeriodHeatMetric,
  heat?: NaturalPeriodHeatEntry
) {
  if (!heat) return title;
  return `${title}，${naturalPeriodHeatMetricLabel(metric)} ${heat.label}`;
}

function naturalPeriodHeatMetricLabel(metric: UsageNaturalPeriodHeatMetric) {
  if (metric === 'tokens') return 'Token';
  if (metric === 'cost') return '费用';
  return '请求数';
}

function naturalPeriodHeatColor(metric: UsageNaturalPeriodHeatMetric) {
  if (metric === 'cost') return 'var(--app-ai, var(--admin-color-model, #722ed1))';
  if (metric === 'requests') return 'var(--app-runtime, var(--admin-color-runtime, #13c2c2))';
  return 'var(--app-primary, var(--admin-color-primary, #3264d6))';
}

function startOfLocalDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfLocalWeek(date: Date) {
  const day = date.getDay();
  const offset = day === 0 ? 6 : day - 1;
  return addDays(startOfLocalDay(date), -offset);
}

function startOfLocalMonth(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function startOfLocalYear(date: Date) {
  return new Date(date.getFullYear(), 0, 1);
}

function addHours(date: Date, hours: number) {
  const next = new Date(date);
  next.setHours(next.getHours() + hours);
  return next;
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function addMonths(date: Date, months: number) {
  return shiftCalendar(date, date.getFullYear(), date.getMonth() + months);
}

function addYears(date: Date, years: number) {
  return shiftCalendar(date, date.getFullYear() + years, date.getMonth());
}

function shiftNaturalPeriod(period: UsageCallVolumePeriod, date: Date, step: number) {
  if (period === 'billing') return date;
  if (period === 'day') return addDays(date, step);
  if (period === 'week') return addDays(date, step * 7);
  if (period === 'year') return addYears(date, step);
  return addMonths(date, step);
}

function sameLocalDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function currentLanguage(): LanguageCode {
  const language = i18n.resolvedLanguage || i18n.language;
  return isLanguageCode(language) ? language : 'zh-CN';
}

function datePickerLocale(language: LanguageCode) {
  if (language === 'en-US') return enUSLocale.DatePicker;
  return zhCNLocale.DatePicker;
}

function dayjsLocaleName(language: LanguageCode) {
  if (language === 'en-US') return 'en';
  return 'zh-cn';
}

function naturalPeriodCopy(language: LanguageCode) {
  const copy: Record<LanguageCode, NaturalPeriodCopy> = {
    'zh-CN': {
      pickerAriaLabel: '选择统计时间',
      shortcutAriaLabel: '快捷选择自然周期',
      shortcutTitle: '快捷选择',
      currentPeriod: '回到当前周期',
      periodLabels: {
        day: '自然日',
        week: '自然周',
        month: '自然月',
        year: '自然年',
        billing: '最近结算周期'
      },
      periodDetails: {
        day: '小时曲线',
        week: '按天曲线',
        month: '按天曲线',
        year: '按月曲线',
        billing: '按天曲线'
      }
    },
    'en-US': {
      pickerAriaLabel: 'Select usage period',
      shortcutAriaLabel: 'Natural period shortcuts',
      shortcutTitle: 'Shortcuts',
      currentPeriod: 'Current period',
      periodLabels: {
        day: 'Day',
        week: 'Week',
        month: 'Month',
        year: 'Year',
        billing: 'Billing cycle'
      },
      periodDetails: {
        day: 'Hourly',
        week: 'Daily',
        month: 'Daily',
        year: 'Monthly',
        billing: 'Daily'
      }
    }
  };

  return copy[language] ?? copy['zh-CN'];
}

function datePickerFormat(period: UsageCallVolumePeriod, language: LanguageCode) {
  return (value: Dayjs) => formatNaturalPeriodValue(period, value, language);
}

function formatNaturalPeriodValue(
  period: UsageCallVolumePeriod,
  value: Dayjs,
  language: LanguageCode
) {
  const date = value.toDate();
  const copy = naturalPeriodCopy(language);
  if (period === 'day') return `${copy.periodLabels.day} · ${formatMonthDay(date)}`;
  if (period === 'week') {
    const weekStart = startOfLocalWeek(date);
    return `${copy.periodLabels.week} · ${formatMonthDay(weekStart)} - ${formatMonthDay(
      addDays(weekStart, 6)
    )}`;
  }
  if (period === 'year') return `${copy.periodLabels.year} · ${date.getFullYear()}`;
  if (period === 'billing') return copy.periodLabels.billing;
  return `${copy.periodLabels.month} · ${date.getFullYear()}-${date.getMonth() + 1}`;
}

export function formatBillingPeriodRange(period?: UsageBillingPeriod) {
  const start = isoDatePart(period?.start);
  const end = previousISODate(period?.end);
  if (!start || !end) return '最近结算周期';
  return `${start} ～ ${end}`;
}

function isoDatePart(value?: string) {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  // Billing dates follow the backend's Shanghai cycle, not the browser zone
  // or the UTC calendar date in the serialized instant.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function previousISODate(value?: string) {
  const datePart = isoDatePart(value);
  if (!datePart) return undefined;
  const date = new Date(`${datePart}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function localDateFromISO(value?: string) {
  const datePart = isoDatePart(value);
  if (!datePart) return undefined;
  const [year, month, day] = datePart.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`;
}

function monthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function yearKey(date: Date) {
  return `${date.getFullYear()}`;
}

function formatMonthDay(date: Date) {
  return `${date.getMonth() + 1}-${date.getDate()}`;
}

function weekdayLabel(date: Date) {
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()];
}

function weekdayLabels(language: LanguageCode) {
  if (language === 'en-US') return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return ['一', '二', '三', '四', '五', '六', '日'];
}

function formatRequestCount(value: number) {
  return `${value.toLocaleString(interfaceLocale())} 次`;
}

function normalizeChartError(error: Error | string) {
  if (typeof error === 'string') return error;
  return error.message || '调用量暂时无法加载，请稍后重试。';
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

function usageChartPalette() {
  if (typeof document === 'undefined') {
    return {
      blue: '#7c3aed',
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

  return {
    blue: token('--app-primary', '--admin-color-primary', '#3264d6'),
    heading: token('--app-heading', '--admin-color-text-heading', '#0f172a'),
    muted: token('--app-muted', '--admin-color-text-secondary', '#64748b'),
    border: token('--app-border', '--admin-color-border', '#cbd5e1'),
    split: token('--app-border-soft', '--admin-color-split', 'rgba(148, 163, 184, 0.18)')
  };
}

function tooltipMarkup(title: string, rows: Array<[string, string]>) {
  return [
    `<div class="usage-call-volume-tooltip-title">${escapeHtml(title)}</div>`,
    ...rows.map(
      ([label, rowValue]) =>
        `<div class="usage-call-volume-tooltip-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(
          rowValue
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
