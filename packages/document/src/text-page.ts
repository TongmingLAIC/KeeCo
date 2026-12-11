const pageSize = 20_000;

export function documentTextPage(content: Uint8Array, requestedOffset: number) {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex -- reject binary data that decodes as UTF-8
  if (/[\u0000-\u0008\u000e-\u001f]/u.test(text)) return null;
  const offset = Math.max(0, Math.min(requestedOffset, text.length));
  return {
    offset,
    text: text.slice(offset, offset + pageSize),
    totalCharacters: text.length,
    nextOffset: offset + pageSize < text.length ? offset + pageSize : null
  };
}
