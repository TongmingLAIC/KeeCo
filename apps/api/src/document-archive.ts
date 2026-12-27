import { inflateRawSync } from 'node:zlib';
import { documentByteBudget } from '@keeco/document';

/**
 * Host callback payload validators, ported from the legacy Go
 * `document/transport/http` (validCodeArchive in invocation.go and the SVG
 * gate in host_preview.go). Dependency-free by workspace rule.
 *
 * Documented platform deviations:
 * - zip64 archives are rejected (the legacy Go reader accepted them); platform
 *   code exports never exceed plain-zip limits;
 * - entry names must be UTF-8 (Go also tolerated CP437 when the UTF-8 flag is
 *   clear); platform tooling always writes UTF-8 names;
 * - the SVG check is a purpose-built XML well-formedness + root-namespace
 *   gate, not a full XML processor; `<!DOCTYPE` stays banned so no DTD
 *   constructs can reach it.
 */

const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[n] = c >>> 0;
}

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC32_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A full source snapshot has 256 files, plus execution and project records. */
const MAX_CODE_ARCHIVE_ENTRIES = 256 + 2;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function decodeName(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function validArchiveName(name: string): boolean {
  if (name === '' || name.length > 240 || name === '.' || name === '..') return false;
  if (name.startsWith('/') || name.startsWith('../') || name.endsWith('/')) return false;
  if (name.includes('\\') || name.includes('\x00') || name.includes('\r') || name.includes('\n'))
    return false;
  // path.Clean(name) === name: no duplicate slashes, no ./ or ../ segments.
  const segments = name.split('/');
  return !segments.some((segment) => segment === '' || segment === '.' || segment === '..');
}

export function validCodeArchive(content: Buffer): boolean {
  // Locate the end-of-central-directory record (comment length must be exact).
  let eocd = -1;
  for (
    let index = content.length - 22;
    index >= 0 && index >= content.length - 22 - 65535;
    index -= 1
  ) {
    if (
      content.readUInt32LE(index) === EOCD_SIGNATURE &&
      index + 22 + content.readUInt16LE(index + 20) === content.length
    ) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) return false;
  if (content.readUInt16LE(eocd + 4) !== 0 || content.readUInt16LE(eocd + 6) !== 0) return false;
  const countDisk = content.readUInt16LE(eocd + 8);
  const count = content.readUInt16LE(eocd + 10);
  if (countDisk !== count || count === 0 || count > MAX_CODE_ARCHIVE_ENTRIES) return false;
  const directorySize = content.readUInt32LE(eocd + 12);
  const directoryOffset = content.readUInt32LE(eocd + 16);
  if (
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff ||
    directoryOffset + directorySize > eocd
  )
    return false;

  const budget = documentByteBudget();
  const names = new Set<string>();
  let total = 0;
  let cursor = directoryOffset;
  for (let entry = 0; entry < count; entry += 1) {
    if (cursor + 46 > content.length || content.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
      return false;
    const flags = content.readUInt16LE(cursor + 8);
    const method = content.readUInt16LE(cursor + 10);
    const crc = content.readUInt32LE(cursor + 16);
    const compressedSize = content.readUInt32LE(cursor + 20);
    const uncompressedSize = content.readUInt32LE(cursor + 24);
    const nameLength = content.readUInt16LE(cursor + 28);
    const extraLength = content.readUInt16LE(cursor + 30);
    const commentLength = content.readUInt16LE(cursor + 32);
    const diskStart = content.readUInt16LE(cursor + 34);
    const externalAttributes = content.readUInt32LE(cursor + 38);
    const localOffset = content.readUInt32LE(cursor + 42);
    if (
      (flags & 1) !== 0 || // encrypted
      diskStart !== 0 ||
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      (method !== 0 && method !== 8)
    )
      return false;
    const nameBytes = content.subarray(cursor + 46, cursor + 46 + nameLength);
    if (nameBytes.length !== nameLength) return false;
    const name = decodeName(nameBytes);
    if (name === null || !validArchiveName(name) || names.has(name)) return false;
    // Legacy file.Mode().IsRegular(): reject MS-DOS directory entries and
    // Unix entries whose mode bits name a non-regular type.
    if ((externalAttributes & 0x10) !== 0) return false;
    const unixMode = externalAttributes >>> 16;
    if (unixMode !== 0 && (unixMode & 0o170000) !== 0o100000) return false;
    names.add(name);
    if (uncompressedSize > budget) return false;
    total += uncompressedSize;
    if (total > budget) return false;

    // Read the local header to locate the entry bytes, verify it agrees with
    // the central directory, and bound synchronous decompression to the
    // declared size so spoofed headers cannot expand beyond the byte budget.
    if (localOffset + 30 > directoryOffset || content.readUInt32LE(localOffset) !== LOCAL_SIGNATURE)
      return false;
    const localFlags = content.readUInt16LE(localOffset + 6);
    const localMethod = content.readUInt16LE(localOffset + 8);
    const localNameLength = content.readUInt16LE(localOffset + 26);
    const localExtraLength = content.readUInt16LE(localOffset + 28);
    if ((localFlags & 1) !== 0 || localMethod !== method || localNameLength !== nameLength)
      return false;
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > directoryOffset) return false;
    if (!content.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes))
      return false;
    const compressed = content.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) {
      data = compressed;
    } else {
      try {
        // Node's zlib requires maxOutputLength >= 1; data.length !== uncompressedSize
        // still rejects any non-empty output when uncompressedSize === 0.
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompressedSize) });
      } catch {
        return false;
      }
    }
    if (data.length !== uncompressedSize || crc32(data) !== crc) return false;

    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return cursor === directoryOffset + directorySize;
}

/**
 * Legacy preview gate: the content must be a well-formed XML document whose
 * root element is `svg` in the http://www.w3.org/2000/svg namespace, with no
 * `<!DOCTYPE` anywhere (checked byte-exactly like the legacy code).
 */
export function validSvgPreview(content: Buffer): boolean {
  if (content.includes('<!DOCTYPE')) return false;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return false;
  }
  const root = parseXmlDocument(text);
  if (root === null || root.local !== 'svg') return false;
  return root.space === 'http://www.w3.org/2000/svg';
}

interface XmlRoot {
  readonly local: string;
  readonly space: string;
}

const XML_NAME_START = /^[A-Za-z_]/;
const XML_NAME_CHAR = /^[A-Za-z0-9._:-]/;

function readXmlName(text: string, start: number): { name: string; end: number } | null {
  if (start >= text.length || !XML_NAME_START.test(text[start]!)) return null;
  let end = start + 1;
  while (end < text.length && XML_NAME_CHAR.test(text[end]!)) end += 1;
  return { name: text.slice(start, end), end };
}

function validEntityReferences(value: string): boolean {
  let index = value.indexOf('&');
  while (index >= 0) {
    const rest = value.slice(index);
    if (!/^&(amp|lt|gt|quot|apos|#[0-9]+|#[xX][0-9a-fA-F]+);/.test(rest)) return false;
    index = value.indexOf('&', index + 1);
  }
  return !value.includes('<');
}

/**
 * Minimal XML well-formedness parser: prolog (BOM, declaration, comments,
 * PIs), exactly one root element, balanced tags, quoted attributes, CDATA and
 * entity references. Returns the root's resolved namespace.
 */
function parseXmlDocument(text: string): XmlRoot | null {
  let index = 0;
  if (text.startsWith('\uFEFF')) index = 1;
  const stack: string[] = [];
  let root: XmlRoot | null = null;

  const skipMisc = (): boolean => {
    for (;;) {
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      if (text.startsWith('<!--', index)) {
        const close = text.indexOf('-->', index + 4);
        if (close < 0) return false;
        index = close + 3;
      } else if (text.startsWith('<?', index)) {
        const close = text.indexOf('?>', index + 2);
        if (close < 0) return false;
        index = close + 2;
      } else {
        return true;
      }
    }
  };

  if (!skipMisc()) return null;

  while (index < text.length) {
    if (text.startsWith('<!--', index)) {
      const close = text.indexOf('-->', index + 4);
      if (close < 0) return null;
      index = close + 3;
      continue;
    }
    if (text.startsWith('<?', index)) {
      const close = text.indexOf('?>', index + 2);
      if (close < 0) return null;
      index = close + 2;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      if (stack.length === 0) return null;
      const close = text.indexOf(']]>', index + 9);
      if (close < 0) return null;
      index = close + 3;
      continue;
    }
    if (text.startsWith('</', index)) {
      const parsed = readXmlName(text, index + 2);
      if (parsed === null) return null;
      let end = parsed.end;
      while (end < text.length && /\s/.test(text[end]!)) end += 1;
      if (text[end] !== '>') return null;
      if (stack.pop() !== parsed.name) return null;
      index = end + 1;
      continue;
    }
    if (text[index] === '<') {
      if (text.startsWith('<!', index)) return null; // DOCTYPE already banned
      const parsed = readXmlName(text, index + 1);
      if (parsed === null) return null;
      if (stack.length === 0 && root !== null) return null; // second root
      const attributes = new Map<string, string>();
      let cursor = parsed.end;
      let selfClosing = false;
      for (;;) {
        while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
        if (text.startsWith('/>', cursor)) {
          selfClosing = true;
          cursor += 2;
          break;
        }
        if (text[cursor] === '>') {
          cursor += 1;
          break;
        }
        const attribute = readXmlName(text, cursor);
        if (attribute === null) return null;
        cursor = attribute.end;
        while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
        if (text[cursor] !== '=') return null;
        cursor += 1;
        while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
        const quote = text[cursor];
        if (quote !== '"' && quote !== "'") return null;
        const valueEnd = text.indexOf(quote, cursor + 1);
        if (valueEnd < 0) return null;
        const value = text.slice(cursor + 1, valueEnd);
        if (!validEntityReferences(value)) return null;
        if (attributes.has(attribute.name)) return null;
        attributes.set(attribute.name, value);
        cursor = valueEnd + 1;
      }
      if (stack.length === 0) {
        // Resolve the root namespace like Go's xml.Unmarshal XMLName.Space.
        const colon = parsed.name.indexOf(':');
        let space: string;
        if (colon >= 0) {
          const declared = attributes.get(`xmlns:${parsed.name.slice(0, colon)}`);
          if (declared === undefined) return null;
          space = declared;
        } else {
          space = attributes.get('xmlns') ?? '';
        }
        root = { local: colon >= 0 ? parsed.name.slice(colon + 1) : parsed.name, space };
      }
      if (!selfClosing) stack.push(parsed.name);
      index = cursor;
      continue;
    }
    // Character data: runs to the next markup, no stray CDATA terminators,
    // every entity reference valid. Text outside the root is whitespace-only.
    const next = text.indexOf('<', index);
    const data = next < 0 ? text.slice(index) : text.slice(index, next);
    if (data.includes(']]>')) return null;
    if (!validEntityReferences(data)) return null;
    if (stack.length === 0 && data.trim() !== '') return null;
    index = next < 0 ? text.length : next;
  }
  return stack.length === 0 ? root : null;
}
