import { describe, expect, it } from 'vitest';
import { tokenAmount } from '../src/client/app/session/token-amount.js';

describe('tokenAmount', () => {
  it('keeps ordinary counts', () => {
    expect(tokenAmount(980)).toBe('980');
    expect(tokenAmount(12_750)).toBe('12.8k');
    expect(tokenAmount(128_000)).toBe('128k');
  });

  it('rolls a rounded 1000 label into the next unit', () => {
    expect(tokenAmount(999.5)).toBe('1k');
    expect(tokenAmount(999_500)).toBe('1M');
    expect(tokenAmount(999_500_000)).toBe('1B');
  });
});
