import { expect, it } from 'vitest';
import { compactCountAxis, compactYuanAxis } from './axis-units';

it('keeps ordinary analysis axis labels', () => {
  expect(compactYuanAxis(50)).toBe('￥50');
  expect(compactYuanAxis(1.23)).toBe('￥1.23');
  expect(compactYuanAxis(13_000)).toBe('￥1.3万');
  expect(compactYuanAxis(1_250)).toBe('￥1.3K');
  expect(compactCountAxis(5_000)).toBe('5.0K');
});

it('rolls a rounded axis label into the next unit', () => {
  expect(compactYuanAxis(9_951)).toBe('￥1.0万');
  expect(compactYuanAxis(99_999_500)).toBe('￥1.0亿');
  expect(compactCountAxis(999_950)).toBe('1.0M');
});
