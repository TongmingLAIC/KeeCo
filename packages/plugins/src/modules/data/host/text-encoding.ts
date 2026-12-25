/**
 * Text source decoding for imported table and document files.
 *
 * Spreadsheets and exports reach the data plugin in whatever encoding the
 * authoring tool produced: UTF-8 (with or without BOM), UTF-16 (Excel's
 * "Unicode text"), or GB18030/GBK (the Chinese Windows default for "CSV
 * (逗号分隔)" and most legacy exports). Decoding as strict UTF-8 alone
 * rejects every non-UTF-8 file, so the byte order mark selects the
 * encoding first and a strict UTF-8 failure falls back to GB18030, which
 * supersedes GBK and GB2312.
 *
 * Binary content stays rejected: the fallback is only tried for bytes that
 * carry no NUL, so a compressed or otherwise binary file is refused instead
 * of being decoded into mojibake.
 */

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function decodeWith(bytes: Uint8Array, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Decode a text file, detecting its encoding. Throws when the bytes are not
 * decodable text. */
export function decodeTextSource(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new Error('data_source_format_unsupported');
  const marked = [
    { bom: UTF8_BOM, encoding: 'utf-8' },
    { bom: UTF16LE_BOM, encoding: 'utf-16le' },
    { bom: UTF16BE_BOM, encoding: 'utf-16be' }
  ].find((candidate) => startsWith(bytes, candidate.bom));
  if (marked) {
    const text = decodeWith(bytes.subarray(marked.bom.length), marked.encoding);
    if (text === null) throw new Error('data_source_encoding_unsupported');
    return text;
  }
  const utf8 = decodeWith(bytes, 'utf-8');
  if (utf8 !== null && !utf8.includes('\0')) return utf8;
  // A NUL byte means the file is not text, or is UTF-16 without a mark.
  if (bytes.includes(0)) throw new Error('data_source_format_unsupported');
  const gb18030 = decodeWith(bytes, 'gb18030');
  if (gb18030 === null) throw new Error('data_source_encoding_unsupported');
  if (gb18030.includes('\0')) throw new Error('data_source_format_unsupported');
  return gb18030;
}
