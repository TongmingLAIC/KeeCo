/** Compact token counts: 980, 12.7k, 128k, 1.2M. */
export function tokenAmount(value: number): string {
  const rounded = Math.round(value);
  if (rounded < 1000) return String(rounded);
  const thousands = value / 1000;
  if (Math.round(thousands) >= 1000) {
    const millions = value / 1_000_000;
    if (Math.round(millions) >= 1000) return `${Math.round(value / 1_000_000_000)}B`;
    if (millions >= 100) return `${Math.round(millions)}M`;
    return `${Number(millions.toFixed(1))}M`;
  }
  if (thousands >= 100) return `${Math.round(thousands)}k`;
  return `${Number(thousands.toFixed(1))}k`;
}
