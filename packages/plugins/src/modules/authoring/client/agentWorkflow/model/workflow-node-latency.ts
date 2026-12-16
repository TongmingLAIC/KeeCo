export function formatWorkflowNodeLatency(latencyMillis: number): string {
  const normalized = Math.max(0, latencyMillis);
  if (normalized < 1_000) {
    const rounded = Math.round(normalized);
    if (rounded < 1_000) return `${rounded} 毫秒`;
  }
  if (normalized < 60_000) {
    const text = (normalized / 1_000).toFixed(1);
    if (Number(text) < 60) return `${text} 秒`;
  }
  return `${(normalized / 60_000).toFixed(1)} 分钟`;
}
