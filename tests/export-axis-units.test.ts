import { expect, it } from 'vitest';
import { formatExportAxisValue } from '../src/client/components/advanced/export-axis-value.js';

it('keeps ordinary export axis labels', () => {
  expect(formatExportAxisValue(1_300_000, 'cost')).toBe('￥1.3万');
  expect(formatExportAxisValue(13_000, 'requests')).toBe('1.3万');
  expect(formatExportAxisValue(12, 'requests')).toBe('12');
});

it('rolls a rounded 10000万 export label into 亿', () => {
  expect(formatExportAxisValue(9_999_950_000, 'cost')).toBe('￥1.0亿');
  expect(formatExportAxisValue(99_999_500, 'requests')).toBe('1.0亿');
});
