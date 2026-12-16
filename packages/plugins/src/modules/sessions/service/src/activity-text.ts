/** One-line activity text. Control bytes are removed. The cut never ends on a
 * high surrogate, so an emoji is not stored as U+FFFD. */
export function activityText(value: unknown, limit = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value
    // Control bytes are intentionally removed from the single-line activity summary.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!clean || clean.length <= limit) return clean || undefined;
  let end = Math.max(0, limit - 1);
  if (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${clean.slice(0, end)}…`;
}
