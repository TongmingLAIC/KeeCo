// Bare Android QuickJS delegates these two calendar operations to the platform timezone database.
function nativeWallTime() {
  return (
    globalThis as { __keecoPersonalWallTime?: (zone: string, epochMs: number) => string | null }
  ).__keecoPersonalWallTime;
}

export function validPersonalTimeZone(timeZone: string): boolean {
  if (typeof globalThis.Intl?.DateTimeFormat !== 'function')
    return typeof nativeWallTime()?.(timeZone, 0) === 'string';
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function personalWallTime(instant: string, timeZone: string): string {
  const date = new Date(instant);
  if (typeof globalThis.Intl?.DateTimeFormat !== 'function') {
    const wall = nativeWallTime()?.(timeZone, date.getTime());
    if (!wall) throw new RangeError('日期或时区无效。');
    return wall;
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const get = (kind: string) => parts.find((part) => part.type === kind)!.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
}
