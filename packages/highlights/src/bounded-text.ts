/** A display prefix of at most `max` UTF-16 units, including the ellipsis.
 * The cut never ends on a high surrogate, so an emoji is not stored as U+FFFD. */
export function boundedText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)}…`;
}
