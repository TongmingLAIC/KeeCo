import { interfaceLocale } from '@keeco/shared/interfaceLocale';

/** Export chart ticks. Cost values are cents: 1,000,000 cents is 1万 yuan. */
export function formatExportAxisValue(value: number, metric: string): string {
  if (metric === 'cost') {
    if (value >= 1_000_000) {
      const text = (value / 1_000_000).toFixed(1);
      if (Number(text) < 10_000) return `￥${text}万`;
      return `￥${(value / 10_000_000_000).toFixed(1)}亿`;
    }
    return `￥${Math.round(value / 100).toLocaleString(interfaceLocale())}`;
  }
  if (value >= 10_000) {
    const text = (value / 10_000).toFixed(1);
    if (Number(text) < 10_000) return `${text}万`;
    return `${(value / 100_000_000).toFixed(1)}亿`;
  }
  return value.toLocaleString(interfaceLocale());
}
