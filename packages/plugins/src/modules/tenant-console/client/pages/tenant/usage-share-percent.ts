/** One-decimal share that does not round a partial split to 0.0% or 100.0%. */
export function formatSharePercent(value: number): string {
  const text = value.toFixed(1);
  if (text === '100.0' && value < 100) return '99.9%';
  if (text === '0.0' && value > 0) return '0.1%';
  return `${text}%`;
}
