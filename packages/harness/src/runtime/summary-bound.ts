/** Bound for a `notice` summary committed to the durable log. */
export const CONTEXT_SUMMARY_MAX_CHARS = 120;

/** Bound one `notice` summary to {@link CONTEXT_SUMMARY_MAX_CHARS}.
 * The cut never ends on a high surrogate, so an emoji is not stored as U+FFFD. */
export function boundContextSummary(summary: string): string {
  if (summary.length <= CONTEXT_SUMMARY_MAX_CHARS) return summary;
  let end = CONTEXT_SUMMARY_MAX_CHARS - 1;
  const code = summary.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${summary.slice(0, end)}…`;
}
