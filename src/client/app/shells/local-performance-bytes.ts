export function formatBytes(value: number | null | undefined) {
  if (value === null || value === undefined) return null;
  const magnitude = Math.abs(value);
  const gigabyte = 1024 ** 3;
  const megabyte = 1024 ** 2;
  const unit =
    magnitude >= gigabyte || Number((magnitude / megabyte).toFixed(1)) >= 1024 ? 'GB' : 'MB';
  const signed = value < 0 ? -magnitude : magnitude;
  return `${(signed / (unit === 'GB' ? gigabyte : megabyte)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}
