export function formatInteractionBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) {
    const text = (bytes / 1024).toFixed(1);
    if (Number(text) < 1024) return `${text} KB`;
  }
  if (bytes >= 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${bytes} B`;
}
