import { describe, expect, it } from 'vitest';
import { shiftCalendar } from '../src/client/components/advanced/calendar-shift.js';

describe('shiftCalendar', () => {
  it('keeps a day that exists in the target month', () => {
    const next = shiftCalendar(new Date(2026, 0, 15, 8, 30), 2026, 1);
    expect(next.getFullYear()).toBe(2026);
    expect(next.getMonth()).toBe(1);
    expect(next.getDate()).toBe(15);
    expect(next.getHours()).toBe(8);
  });

  it('clamps a day the target month does not have', () => {
    const february = shiftCalendar(new Date(2026, 0, 31), 2026, 1);
    expect(february.getFullYear()).toBe(2026);
    expect(february.getMonth()).toBe(1);
    expect(february.getDate()).toBe(28);
    const leap = shiftCalendar(new Date(2024, 1, 29), 2025, 1);
    expect(leap.getFullYear()).toBe(2025);
    expect(leap.getMonth()).toBe(1);
    expect(leap.getDate()).toBe(28);
  });
});
