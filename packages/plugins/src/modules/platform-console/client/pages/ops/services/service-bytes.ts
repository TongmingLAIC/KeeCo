export function formatServiceBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const megabytes = bytes / 1_048_576;
  if (Number(megabytes.toFixed(0)) >= 1024) return `${(bytes / 1_073_741_824).toFixed(0)} GB`;
  return `${megabytes.toFixed(0)} MB`;
}
