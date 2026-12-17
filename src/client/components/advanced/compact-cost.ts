import { interfaceLocale } from '@keeco/shared/interfaceLocale';

/** Compact yuan labels. `cents` is the minor unit, so 1,000,000 cents is 1万 yuan. */
export function formatCompactCost(cents: number): string {
  const yuan = Math.round(cents / 100);
  if (yuan < 10_000) return `￥${yuan.toLocaleString(interfaceLocale())}`;
  const wan = (cents / 1_000_000).toFixed(2);
  if (Number(wan) < 10_000) return `￥${wan}万`;
  return `￥${(cents / 10_000_000_000).toFixed(2)}亿`;
}
