import { describe, expect, it } from 'vitest';
import { formatCompactCost } from '../src/client/components/advanced/compact-cost.js';

describe('formatCompactCost', () => {
  it('keeps small amounts in yuan', () => {
    expect(formatCompactCost(50_000)).toContain('500');
    expect(formatCompactCost(50_000)).not.toContain('万');
  });

  it('rolls a rounded 10000 yuan label into 万 and 亿', () => {
    expect(formatCompactCost(999_950)).toBe('￥1.00万');
    expect(formatCompactCost(1_300_000)).toBe('￥1.30万');
    expect(formatCompactCost(9_999_995_000)).toBe('￥1.00亿');
    expect(formatCompactCost(13_000_000_000)).toBe('￥1.30亿');
  });
});
