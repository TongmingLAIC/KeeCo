/** One-decimal success rate that stays below 100% while any request failed. */
export function formatSuccessPercent(successCount: number, requestCount: number): string {
  if (!(requestCount > 0)) return '—';
  const value = (successCount / requestCount) * 100;
  const text = value.toFixed(1);
  if (text === '100.0' && successCount < requestCount) return '99.9%';
  if (text === '0.0' && successCount > 0) return '0.1%';
  return `${text}%`;
}
