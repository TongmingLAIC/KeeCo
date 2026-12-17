/** Compact bounds for a model input-token range. */
export function formatRangeBound(value: number): string {
  const millions = Number((value / 1_000_000).toFixed(1));
  if (value >= 1_000_000_000 || (value >= 1_000_000 && millions >= 1_000)) {
    return `${Number((value / 1_000_000_000).toFixed(1))}B`;
  }
  if (value >= 1_000_000 || (value >= 1_000 && Math.round(value / 1_000) >= 1_000)) {
    return `${millions}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return `${value}`;
}
