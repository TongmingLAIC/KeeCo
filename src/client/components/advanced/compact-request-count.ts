import { interfaceLocale } from '@keeco/shared/interfaceLocale';

export function compactRequestCount(value: number): string {
  if (value >= 10_000) {
    const text = (value / 10_000).toFixed(1);
    if (Number(text) < 10_000) return `${text}万`;
    return `${(value / 100_000_000).toFixed(1)}亿`;
  }
  return value.toLocaleString(interfaceLocale());
}
