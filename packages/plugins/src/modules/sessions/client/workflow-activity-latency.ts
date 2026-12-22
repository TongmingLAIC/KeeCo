export function workflowActivityLatency(millis: number): string {
  const normalized = Math.max(0, millis);
  if (normalized < 1_000) {
    const rounded = Math.round(normalized);
    if (rounded < 1_000) return `${rounded}ms`;
  }
  const seconds = (normalized / 1_000).toFixed(1);
  if (Number(seconds) < 60) return `${seconds}s`;
  return `${(normalized / 60_000).toFixed(1)}m`;
}
