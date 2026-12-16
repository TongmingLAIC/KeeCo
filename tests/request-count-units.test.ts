import { expect, it } from 'vitest';
import { compactRequestCount } from '../src/client/components/advanced/compact-request-count.js';

it('keeps ordinary request counts and 万 labels', () => {
  expect(compactRequestCount(12)).toBe('12');
  expect(compactRequestCount(13_000)).toBe('1.3万');
});

it('rolls a rounded 10000.0万 request count into 亿', () => {
  expect(compactRequestCount(99_999_500)).toBe('1.0亿');
});
