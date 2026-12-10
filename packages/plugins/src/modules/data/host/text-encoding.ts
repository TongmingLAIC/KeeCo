function decodeStrict(encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030', bytes: Uint8Array) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error('data_source_encoding_unsupported');
  }
}

/**
 * Decodes plain-text/CSV source bytes across UTF-8 (with or without BOM),
 * UTF-16LE/BE (with BOM), and GB18030/GBK. Rejects binary files containing NUL
 * bytes with `data_source_format_unsupported` and undecodable text encodings
 * with `data_source_encoding_unsupported`.
 */
export function decodeDataText(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new Error('data_source_format_unsupported');

  // Reject UTF-32 BOMs explicitly before checking UTF-16LE (FF FE) or NUL bytes.
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) ||
      (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff))
  ) {
    throw new Error('data_source_encoding_unsupported');
  }

  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decodeStrict('utf-16le', bytes);
    if (text.includes('\0')) throw new Error('data_source_format_unsupported');
    return text;
  }

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = decodeStrict('utf-16be', bytes);
    if (text.includes('\0')) throw new Error('data_source_format_unsupported');
    return text;
  }

  if (bytes.includes(0)) throw new Error('data_source_format_unsupported');

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeStrict('utf-8', bytes);
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const text = decodeStrict('gb18030', bytes);
    if (text.includes('\0')) throw new Error('data_source_format_unsupported');
    return text;
  }
}

export const decodeTextSource = decodeDataText;
