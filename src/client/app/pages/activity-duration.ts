export function activityDurationText(
  startedAt: string | undefined,
  completedAt: string | undefined
): string | undefined {
  if (!startedAt || !completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const millis = end - start;
  if (millis < 60_000) {
    const text = (millis / 1_000).toFixed(1);
    if (Number(text) < 60) return `${text}s`;
  }
  const totalSeconds = Math.round(millis / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}
