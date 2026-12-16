import { describe, expect, it, vi } from 'vitest';
import { i18n, setupI18n } from './i18n';
import {
  formatActivityDateTime,
  formatFullDateTime,
  formatTokens,
  formatTokenWindow,
  formatYuanByCurrency,
  originalCurrencyAmount,
  parseTokenWindow
} from './format';

it('reads exact original currency and supports earlier statistics responses', () => {
  const base = { currency: 'USD' as const, costCents: 0 };
  expect(originalCurrencyAmount({ ...base, cost: 0, costDecimal: '0.000000000001' })).toBe(
    '0.000000000001'
  );
  expect(originalCurrencyAmount({ ...base, cost: '0.000015' })).toBe('0.000015');
  expect(originalCurrencyAmount({ ...base, cost: 1.23, costCents: 123 })).toBe('1.23');
  expect(originalCurrencyAmount({ ...base, costCents: 2 })).toBe('0.02');
});

describe('formatActivityDateTime', () => {
  it('falls back to source labels before i18n is initialized', async () => {
    vi.resetModules();
    const { default: i18next } = await import('i18next');
    const uninitialized = i18next.createInstance();
    vi.doMock('./i18n', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./i18n')>();
      return { ...actual, i18n: uninitialized };
    });
    try {
      const { formatActivityDateTime: formatBeforeInit } = await import('./format');
      const now = new Date('2026-01-01T00:10:00');
      expect(formatBeforeInit('2026-01-01T00:05:00', now)).toBe('今天 00:05');
      expect(formatBeforeInit('2025-12-31T23:55:00', now)).toBe('昨天 23:55');
    } finally {
      vi.doUnmock('./i18n');
      vi.resetModules();
    }
  });

  it('uses the interface language for relative calendar days', async () => {
    setupI18n('zh-CN');
    const previous = i18n.language || 'zh-CN';
    try {
      await i18n.changeLanguage('en-US');
      const now = new Date('2026-01-01T00:10:00');
      expect(formatActivityDateTime('2026-01-01T00:05:00', now)).toBe('Today 00:05');
      expect(formatActivityDateTime('2025-12-31T23:55:00', now)).toBe('Yesterday 23:55');
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it('uses calendar days across month and year boundaries and retains older years', async () => {
    setupI18n('zh-CN');
    const previous = i18n.language || 'zh-CN';
    try {
      await i18n.changeLanguage('zh-CN');
      const now = new Date('2026-01-01T00:10:00');
      expect(formatActivityDateTime('2026-01-01T00:05:00', now)).toBe('今天 00:05');
      expect(formatActivityDateTime('2025-12-31T23:55:00', now)).toBe('昨天 23:55');
      expect(formatActivityDateTime('2025-12-30T12:30:00', now)).toBe('2025-12-30 12:30');
      expect(formatActivityDateTime('2026-02-01T12:30:00', now)).toBe('02-01 12:30');
      expect(formatActivityDateTime('invalid', now)).toBe('—');
    } finally {
      await i18n.changeLanguage(previous);
    }
  });
});

describe('formatFullDateTime', () => {
  it('formats timestamps as yyyy-mm-dd hh24:mm:ss', () => {
    expect(formatFullDateTime('2026-06-22T03:04:05')).toBe('2026-06-22 03:04:05');
  });

  it('returns a dash for empty or invalid timestamps', () => {
    expect(formatFullDateTime(undefined)).toBe('—');
    expect(formatFullDateTime('not-a-date')).toBe('—');
  });
});

describe('formatTokens', () => {
  it('formats Chinese token counts as whole numbers, 万 or 亿 with up to two decimals', () => {
    expect(formatTokens(1234, 'zh-CN')).toBe('1,234');
    expect(formatTokens(16405000, 'zh-CN')).toBe('1640.5万');
    expect(formatTokens(123456789, 'zh-CN')).toBe('1.23亿');
    expect(formatTokens(99_999_950, 'zh-CN')).toBe('1亿');
  });

  it('formats English token counts as whole numbers, K, M or B with up to two decimals', () => {
    expect(formatTokens(999, 'en-US')).toBe('999');
    expect(formatTokens(1234, 'en-US')).toBe('1.23K');
    expect(formatTokens(1_640_500, 'en-US')).toBe('1.64M');
    expect(formatTokens(1_234_567_890, 'en-US')).toBe('1.23B');
    expect(formatTokens(999_999, 'en-US')).toBe('1M');
  });
});

describe('token window helpers', () => {
  it('formats context windows as compact public-model labels', () => {
    expect(formatTokenWindow(128000)).toBe('128K');
    expect(formatTokenWindow(1000000)).toBe('1M');
    expect(formatTokenWindow('1M')).toBe('1M');
    expect(formatTokenWindow(1500000)).toBe('1.5M');
    expect(formatTokenWindow(999_500)).toBe('1M');
    expect(formatTokenWindow(1_000_000_000)).toBe('1B');
    expect(formatTokenWindow(999_500_000)).toBe('999.5M');
    expect(formatTokenWindow(999_950_000)).toBe('1B');
    expect(formatTokenWindow(0)).toBe('-');
    expect(formatTokenWindow(Infinity)).toBe('-');
    expect(formatTokenWindow(4096.5)).toBe('-');
  });

  it('parses numeric, K, and M context window inputs', () => {
    expect(parseTokenWindow('128K')).toBe(128000);
    expect(parseTokenWindow('1M')).toBe(1000000);
    expect(parseTokenWindow('1.5M')).toBe(1500000);
    expect(parseTokenWindow('1048576')).toBe(1048576);
    expect(parseTokenWindow('1,000,000')).toBe(1000000);
  });

  it('rejects ambiguous or unsafe context window inputs', () => {
    expect(parseTokenWindow('128KB')).toBeNull();
    expect(parseTokenWindow('1.2')).toBeNull();
    expect(parseTokenWindow('-1')).toBeNull();
    expect(parseTokenWindow(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
  });
});

describe('formatYuanByCurrency', () => {
  it('formats converted mixed-currency settlement as one CNY total', () => {
    expect(
      formatYuanByCurrency(
        [
          { currency: 'CNY', cost: 12 },
          { currency: 'USD', cost: 1 }
        ],
        18.79
      )
    ).toBe('￥18.79');
  });

  it('keeps single-currency provider amounts in their original currency', () => {
    expect(formatYuanByCurrency([{ currency: 'USD', cost: 1 }], 1)).toBe('$1.00');
  });
});
