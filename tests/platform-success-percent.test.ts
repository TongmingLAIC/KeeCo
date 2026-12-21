import { describe, expect, it } from 'vitest';
import { formatSuccessPercent } from '../packages/plugins/src/modules/platform-console/client/pages/center/platform-success-percent.js';

describe('formatSuccessPercent', () => {
  it('keeps exact rates', () => {
    expect(formatSuccessPercent(100, 100)).toBe('100.0%');
    expect(formatSuccessPercent(0, 10)).toBe('0.0%');
    expect(formatSuccessPercent(1, 2)).toBe('50.0%');
  });

  it('does not round a partial rate to 0% or 100%', () => {
    expect(formatSuccessPercent(9996, 10000)).toBe('99.9%');
    expect(formatSuccessPercent(1, 10000)).toBe('0.1%');
  });
});
