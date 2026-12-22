const REALTIME_LINE_LIMIT = 8192;

export function clipRealtimeLine(data: string): string {
  if (data.length <= REALTIME_LINE_LIMIT) return data;
  let end = REALTIME_LINE_LIMIT;
  const code = data.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${data.slice(0, end)}…`;
}
