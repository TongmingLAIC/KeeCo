export function formatContextBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const roundedKilobytes = Math.round(bytes / 1024);
  if (roundedKilobytes < 1024) return `${roundedKilobytes} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
