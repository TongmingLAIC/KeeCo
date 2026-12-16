function headEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) return end - 1;
  }
  return end;
}

function tailStart(text: string, start: number): number {
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) return start + 1;
  }
  return start;
}

/** Keep the start and end of a long tool result without splitting an emoji. */
export function shortenToolResultText(text: string): string {
  if (text.length <= 4_096) return text;
  const head = text.slice(0, headEnd(text, 2_000));
  const tail = text.slice(tailStart(text, text.length - 1_000));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n…[${omitted} characters omitted]…\n${tail}`;
}
