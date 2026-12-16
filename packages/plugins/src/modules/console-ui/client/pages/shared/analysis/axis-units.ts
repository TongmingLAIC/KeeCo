import { interfaceLocale } from '@keeco/shared/interfaceLocale';

/** Compact yuan axis label. A rounded 10.0K or 10000.0万 moves to the next unit. */
export function compactYuanAxis(value: number): string {
  const absolute = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (absolute >= 10_000) {
    const text = (absolute / 10_000).toFixed(1);
    if (Number(text) < 10_000) return `￥${sign}${text}万`;
    return `￥${sign}${(absolute / 100_000_000).toFixed(1)}亿`;
  }
  if (absolute >= 1_000) {
    const text = (absolute / 1_000).toFixed(1);
    if (Number(text) < 10) return `￥${sign}${text}K`;
    return `￥${sign}${(absolute / 10_000).toFixed(1)}万`;
  }
  return `￥${value.toLocaleString(interfaceLocale(), {
    minimumFractionDigits: absolute > 0 && absolute < 10 ? 2 : 0,
    maximumFractionDigits: absolute > 0 && absolute < 10 ? 2 : 0
  })}`;
}

/** Compact count axis label. A rounded 1000.0K moves to millions. */
export function compactCountAxis(value: number): string {
  const absolute = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (absolute >= 1_000_000) return `${sign}${(absolute / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) {
    const text = (absolute / 1_000).toFixed(1);
    if (Number(text) < 1_000) return `${sign}${text}K`;
    return `${sign}${(absolute / 1_000_000).toFixed(1)}M`;
  }
  return Math.round(value).toLocaleString(interfaceLocale());
}
