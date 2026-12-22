/** Cache size shown on the project environment panel. */
export function formatEnvironmentBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const kilobytes = (value / 1024).toFixed(1);
  if (value < 1024 * 1024 && Number(kilobytes) < 1024) return `${kilobytes} KB`;
  const megabytes = (value / 1024 / 1024).toFixed(1);
  if (Number(megabytes) < 1024) return `${megabytes} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
