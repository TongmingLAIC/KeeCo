const KIBIBYTE = 1024;
const MEBIBYTE = 1024 * 1024;
const GIBIBYTE = 1024 * 1024 * 1024;

/** Binary byte labels for a gateway trace payload. */
export function formatByteCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < KIBIBYTE) return `${value} B`;
  const kibibytes = (value / KIBIBYTE).toFixed(1);
  if (value < MEBIBYTE && Number(kibibytes) < KIBIBYTE) return `${kibibytes} KiB`;
  const mebibytes = (value / MEBIBYTE).toFixed(1);
  if (value < GIBIBYTE && Number(mebibytes) < KIBIBYTE) return `${mebibytes} MiB`;
  return `${(value / GIBIBYTE).toFixed(1)} GiB`;
}
