const MAX_WORK_CONTENT = 16_000;

/** Visible work-management text, cut without splitting an emoji. */
export function boundedWorkContent(text: string): string {
  if (text.length <= MAX_WORK_CONTENT) return text;
  let end = MAX_WORK_CONTENT;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}
