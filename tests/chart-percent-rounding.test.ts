import { describe, expect, it } from 'vitest';
import { formatChartPercent } from '../packages/plugins/src/modules/office/kernel/src/chart-percent.ts';

describe('formatChartPercent', () => {
  it('keeps exact and ordinary shares', () => {
    expect(formatChartPercent(0, 10)).toBe('0%');
    expect(formatChartPercent(5, 10)).toBe('50%');
    expect(formatChartPercent(10, 10)).toBe('100%');
    expect(formatChartPercent(1234, 10000)).toBe('12.3%');
  });

  it('does not round a partial slice to 0% or 100%', () => {
    expect(formatChartPercent(9996, 10000)).toBe('99.9%');
    expect(formatChartPercent(4, 10000)).toBe('0.1%');
  });
});
