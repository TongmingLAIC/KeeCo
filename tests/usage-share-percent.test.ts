import { describe, expect, it } from 'vitest';
import { formatSharePercent } from '../packages/plugins/src/modules/tenant-console/client/pages/tenant/usage-share-percent.ts';

describe('formatSharePercent', () => {
  it('keeps ordinary shares', () => {
    expect(formatSharePercent(0)).toBe('0.0%');
    expect(formatSharePercent(100)).toBe('100.0%');
    expect(formatSharePercent(12.34)).toBe('12.3%');
  });

  it('does not hide the smaller side of a split', () => {
    expect(formatSharePercent(99.96)).toBe('99.9%');
    expect(formatSharePercent(0.04)).toBe('0.1%');
  });
});
