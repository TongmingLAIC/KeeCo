/**
 * Decode text-oriented data sources (CSV, TXT, MD, JSON) with BOM recognition
 * (UTF-8 / UTF-16LE / UTF-16BE) and GB18030 (GBK superset) fallback for
 * Windows Excel/WPS exports. Binary payloads and undecodable byte sequences
 * fail with the plugin-scoped `data_source_format_unsupported` error code
 * rather than leaking a raw TextDecoder TypeError.
 */
export function decodeDataTextBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    if (bytes.includes(0)) throw new Error('data_source_format_unsupported');
    return decodeStrict(bytes, 'utf-8');
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    if ((bytes.byteLength - 2) % 2 !== 0) throw new Error('data_source_format_unsupported');
    const text = decodeStrict(bytes, 'utf-16le');
    if (text.includes('\0')) throw new Error('data_source_format_unsupported');
    return text;
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    if ((bytes.byteLength - 2) % 2 !== 0) throw new Error('data_source_format_unsupported');
    const text = decodeStrict(bytes, 'utf-16be');
    if (text.includes('\0')) throw new Error('data_source_format_unsupported');
    return text;
  }
  if (bytes.includes(0)) throw new Error('data_source_format_unsupported');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return decodeStrict(bytes, 'gb18030');
  }
}

function decodeStrict(
  bytes: Uint8Array,
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'
): string {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error('data_source_format_unsupported');
  }
}
