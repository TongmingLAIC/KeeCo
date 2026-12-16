// eslint-disable-next-line no-control-regex -- Strip native metadata control characters before display.
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f]/g;

/** Native history is shown to the owner. A cut must not end on a lone surrogate. */
export function nativeDisplayText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  let end = Math.min(Math.max(0, limit), value.length);
  if (end < value.length && end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end).replace(DISPLAY_CONTROL, ' ').trim();
}
