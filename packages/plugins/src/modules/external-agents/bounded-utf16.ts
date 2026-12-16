/** Keep a stored activity field inside a code-unit budget without splitting an emoji. */
export function boundedUtf16(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  let end = Math.min(Math.max(0, max), text.length);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}
