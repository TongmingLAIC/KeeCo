import { describe, expect, it } from 'vitest';
import { relativeTimeLabel } from './dateTime';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('relativeTimeLabel', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const label = (offsetMs: number) =>
    relativeTimeLabel(new Date(now.getTime() - offsetMs).toISOString(), now);

  it('floors minutes below an hour', () => {
    expect(label(59 * MINUTE)).toBe('59 分钟前');
  });

  it('switches to hours at 60 minutes', () => {
    expect(label(60 * MINUTE)).toBe('1 小时前');
  });

  it('floors hours below a day', () => {
    expect(label(23 * HOUR)).toBe('23 小时前');
  });

  it('switches to days at 24 hours', () => {
    expect(label(DAY)).toBe('1 天前');
  });

  it('keeps days below a week', () => {
    expect(label(6 * DAY)).toBe('6 天前');
  });

  it('shows the month and day from one week on', () => {
    expect(label(7 * DAY)).toBe('12月18日');
  });

  it('keeps the month and day within a year', () => {
    expect(label(200 * DAY)).toBe('6月8日');
  });

  it('shows the year past one year', () => {
    expect(label(366 * DAY)).toBe('2025-12-24');
  });
});
