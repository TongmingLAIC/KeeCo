import { expect, it } from 'vitest';
import { parsePriceToNanos, parsePriceToPicos } from '../packages/usage/src/pricing.js';

it('preserves valid numeric exponents at the ledger scale without rounding', () => {
  expect(parsePriceToNanos(2.5e-7)).toBe(250n);
  expect(parsePriceToPicos(1e-12)).toBe(1n);
  expect(parsePriceToPicos(1.5e-11)).toBe(15n);
  expect(parsePriceToNanos(1e-10)).toBeNull();
  expect(() => parsePriceToPicos(1e-13)).toThrow();
});
