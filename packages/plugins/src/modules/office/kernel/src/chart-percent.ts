/** Pie and doughnut labels. A non-zero slice never reads as 0% or 100%. */
export function formatChartPercent(value: number, total: number): string {
  const percent = total ? (Math.max(0, value) / total) * 100 : 0;
  if (!Number.isInteger(percent)) {
    const text = percent.toFixed(1);
    if (text === '100.0') return '99.9%';
    if (text === '0.0' && percent > 0) return '0.1%';
    return `${Number(text)}%`;
  }
  return `${percent}%`;
}
