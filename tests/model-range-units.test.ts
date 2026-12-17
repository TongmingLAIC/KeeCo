import { describe, expect, it } from 'vitest';
import { formatRangeBound } from '../packages/plugins/src/modules/tenant-console/client/pages/tenant/range-bound.ts';

describe('formatRangeBound', () => {
  it('keeps ordinary bounds', () => {
    expect(formatRangeBound(128)).toBe('128');
    expect(formatRangeBound(8_000)).toBe('8K');
    expect(formatRangeBound(1_500_000)).toBe('1.5M');
  });

  it('rolls a rounded 1000 label into the next unit', () => {
    expect(formatRangeBound(999_500)).toBe('1M');
    expect(formatRangeBound(999_950_000)).toBe('1B');
  });
});
