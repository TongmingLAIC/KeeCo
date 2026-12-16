import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import type { UsageBillingPeriod, UsageQueryParams } from '@keeco/shared/api';

dayjs.extend(isoWeek);

export type AnalysisTimePreset = 'today' | 'week' | 'month' | 'year';
export type AnalysisSpecialPeriod = 'billing';

export type AnalysisRangeValue = [Dayjs, Dayjs];

/** Trend bucket size driven by the page range toolbar. */
export type AnalysisTrendInterval = 'hour' | 'day' | 'month';

export function getTimeDistance(type: AnalysisTimePreset): AnalysisRangeValue {
  const now = dayjs();
  if (type === 'today') {
    return [now.startOf('day'), now.endOf('day')];
  }
  if (type === 'week') {
    return [now.startOf('isoWeek'), now.endOf('isoWeek')];
  }
  if (type === 'month') {
    return [now.startOf('month'), now.endOf('month')];
  }
  return [now.startOf('year'), now.endOf('year')];
}

export function createDefaultAnalysisRange(): AnalysisRangeValue {
  return getTimeDistance('month');
}

/** Inclusive rolling window ending today. Seven days is today and the six days before it. */
export function getRecentDays(days: number): AnalysisRangeValue {
  const now = dayjs();
  const span = Math.max(1, Math.floor(days));
  return [now.subtract(span - 1, 'day').startOf('day'), now.endOf('day')];
}

export function isRecentDays(range: AnalysisRangeValue | null | undefined, days: number): boolean {
  if (!range?.[0] || !range?.[1]) return false;
  const [start, end] = getRecentDays(days);
  return range[0].isSame(start, 'day') && range[1].isSame(end, 'day');
}

export function matchTimePreset(
  range: AnalysisRangeValue | null | undefined
): AnalysisTimePreset | null {
  if (!range?.[0] || !range?.[1]) return null;
  for (const preset of ['today', 'week', 'month', 'year'] as const) {
    const [start, end] = getTimeDistance(preset);
    if (range[0].isSame(start, 'day') && range[1].isSame(end, 'day')) {
      return preset;
    }
  }
  return null;
}

/**
 * today → hour; week/month → day; year → month.
 * Custom ranges follow span heuristics.
 */
export function analysisTrendInterval(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): AnalysisTrendInterval {
  if (period === 'billing') return 'day';
  switch (matchTimePreset(range)) {
    case 'today':
      return 'hour';
    case 'week':
    case 'month':
      return 'day';
    case 'year':
      return 'month';
    default: {
      const spanHours = Math.max(1, range[1].diff(range[0], 'hour', true));
      if (spanHours <= 48) return 'hour';
      if (spanHours > 180 * 24) return 'month';
      return 'day';
    }
  }
}

export function toUsageQueryParams(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): UsageQueryParams {
  if (period === 'billing') {
    return { period: 'billing', interval: 'day' };
  }
  const [from, to] = range;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    interval: analysisTrendInterval(range)
  };
}

/** Period prefix for KPI titles that follow the page range toolbar. */
export function analysisPeriodLabel(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): string {
  if (period === 'billing') return '结算周期';
  if (matchTimePreset(range) == null && isRecentDays(range, 7)) return '最近 7 天';
  switch (matchTimePreset(range)) {
    case 'today':
      return '今日';
    case 'week':
      return '本周';
    case 'month':
      return '本月';
    case 'year':
      return '本年';
    default:
      return '区间';
  }
}

/** Average footnote label aligned with trend bucket size. */
export function analysisAverageLabel(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): string {
  switch (analysisTrendInterval(range, period)) {
    case 'hour':
      return '时段均值';
    case 'month':
      return '月均';
    case 'day':
    default:
      return '日均';
  }
}

export function analysisBucketGrainLabel(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): string {
  switch (analysisTrendInterval(range, period)) {
    case 'hour':
      return '按小时';
    case 'month':
      return '按月';
    case 'day':
    default:
      return '按天';
  }
}

// Billing periods are service-owned Shanghai calendar dates. The wire sends UTC
// instants and an exclusive end; the date picker displays inclusive civil days.
export function billingPeriodRange(period?: UsageBillingPeriod): AnalysisRangeValue | null {
  if (!period) return null;
  const start = Date.parse(period.start);
  const end = Date.parse(period.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const calendarDate = (instant: number) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(instant);
    const part = (kind: string) => parts.find((value) => value.type === kind)?.value;
    return dayjs(`${part('year')}-${part('month')}-${part('day')}`);
  };
  return [calendarDate(start).startOf('day'), calendarDate(end - 1).endOf('day')];
}
