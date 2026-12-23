import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';
import {
  analysisAverageLabel,
  billingPeriodRange,
  analysisBucketGrainLabel,
  analysisPeriodLabel,
  analysisTrendInterval,
  createDefaultAnalysisRange,
  getTimeDistance,
  matchTimePreset,
  toUsageQueryParams
} from './analysisTimeRange';

describe('analysisTimeRange', () => {
  it('defaults to the current month', () => {
    const range = createDefaultAnalysisRange();
    expect(matchTimePreset(range)).toBe('month');
  });

  it('displays the inclusive Shanghai calendar days for a short billing month', () => {
    const range = billingPeriodRange({
      cycleDay: 31,
      key: '2026-02',
      start: '2026-02-27T16:00:00.000Z',
      end: '2026-03-30T16:00:00.000Z'
    });
    expect(range?.map((day) => day.format('YYYY-MM-DD'))).toEqual(['2026-02-28', '2026-03-30']);
  });

  it('maps presets to trend intervals', () => {
    expect(analysisTrendInterval(getTimeDistance('today'))).toBe('hour');
    expect(analysisTrendInterval(getTimeDistance('week'))).toBe('day');
    expect(analysisTrendInterval(getTimeDistance('month'))).toBe('day');
    expect(analysisTrendInterval(getTimeDistance('year'))).toBe('month');
    expect(toUsageQueryParams(getTimeDistance('today')).interval).toBe('hour');
    expect(toUsageQueryParams(getTimeDistance('year')).interval).toBe('month');
    expect(toUsageQueryParams(getTimeDistance('month'), 'billing')).toEqual({
      period: 'billing',
      interval: 'day'
    });
  });

  it('labels KPI copy from the selected period', () => {
    expect(analysisPeriodLabel(getTimeDistance('today'))).toBe('今日');
    expect(analysisPeriodLabel(getTimeDistance('week'))).toBe('本周');
    expect(analysisPeriodLabel(getTimeDistance('month'))).toBe('本月');
    expect(analysisPeriodLabel(getTimeDistance('year'))).toBe('本年');
    expect(analysisPeriodLabel([dayjs('2026-01-01'), dayjs('2026-01-10')])).toBe('区间');
    expect(analysisAverageLabel(getTimeDistance('today'))).toBe('时段均值');
    expect(analysisAverageLabel(getTimeDistance('month'))).toBe('日均');
    expect(analysisAverageLabel(getTimeDistance('year'))).toBe('月均');
    expect(analysisBucketGrainLabel(getTimeDistance('today'))).toBe('按小时');
    expect(analysisBucketGrainLabel(getTimeDistance('week'))).toBe('按天');
    expect(analysisBucketGrainLabel(getTimeDistance('year'))).toBe('按月');
    expect(analysisPeriodLabel(getTimeDistance('month'), 'billing')).toBe('结算周期');
  });
});
