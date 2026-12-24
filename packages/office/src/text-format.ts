import { utf8ByteLength } from '@keeco/contracts/utf8';
import { officeBytes, concatOfficeBytes } from './platform.js';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { documentByteBudget, assertDocumentResources } from '@keeco/document/portable';
import { OfficeError, assertOfficeControlBudget } from '@keeco/office-kernel';
import type { OfficeFormat } from './formats-core.js';

type SourceFormat = Extract<OfficeFormat, 'markdown' | 'text' | 'code'>;
type SourceEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';

interface Source {
  text: string;
  encoding: SourceEncoding;
}

export interface TextEngineResult {
  document: Uint8Array;
  metadata: Record<string, unknown>;
}

interface PatchCommand {
  type: 'patchSourceRange';
  startCharacter: number;
  endCharacter: number;
  expectedText: string;
  replacement: string;
}

interface ReplaceCommand {
  type: 'replaceSourceText';
  find: string;
  replacement: string;
  expectedMatches: number;
}

function invalid(message = 'source document is invalid'): never {
  throw new OfficeError('operationInvalid', message);
}

function stale(message = 'source range no longer matches'): never {
  throw new OfficeError('versionConflict', message);
}

function validText(value: string): boolean {
  if (value.includes('\0')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function decodeUtf16(content: Uint8Array, littleEndian: boolean): string {
  if (content.length % 2 !== 0) invalid('source has an incomplete UTF-16 unit');
  let text = '';
  for (let index = 0; index < content.length; index += 2) {
    const first = littleEndian
      ? content[index]! | (content[index + 1]! << 8)
      : (content[index]! << 8) | content[index + 1]!;
    if (first === 0) invalid('source contains NUL');
    if (first >= 0xd800 && first <= 0xdbff) {
      if (index + 3 >= content.length) invalid('source has an incomplete surrogate pair');
      const second = littleEndian
        ? content[index + 2]! | (content[index + 3]! << 8)
        : (content[index + 2]! << 8) | content[index + 3]!;
      if (second < 0xdc00 || second > 0xdfff) invalid('source has an invalid surrogate pair');
      text += String.fromCharCode(first, second);
      index += 2;
    } else if (first >= 0xdc00 && first <= 0xdfff) {
      invalid('source has an isolated low surrogate');
    } else text += String.fromCharCode(first);
  }
  return text;
}

export function decodeTextSource(content: Uint8Array): Source {
  assertDocumentResources(content.length, 'Office 文件读取');
  if (content.length === 0) invalid();
  if (content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(content.subarray(3));
      if (!validText(text)) invalid();
      return { text, encoding: 'utf-8-bom' };
    } catch {
      return invalid();
    }
  }
  if (content[0] === 0xff && content[1] === 0xfe)
    return { text: decodeUtf16(content.subarray(2), true), encoding: 'utf-16le' };
  if (content[0] === 0xfe && content[1] === 0xff)
    return { text: decodeUtf16(content.subarray(2), false), encoding: 'utf-16be' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    if (!validText(text)) invalid();
    return { text, encoding: 'utf-8' };
  } catch {
    return invalid();
  }
}

function encodeTextSource(source: Source, text: string): Uint8Array {
  if (!validText(text)) invalid();
  if (source.encoding === 'utf-8' || source.encoding === 'utf-8-bom') {
    const bytes = officeBytes(text);
    const output =
      source.encoding === 'utf-8-bom'
        ? concatOfficeBytes([officeBytes([0xef, 0xbb, 0xbf]), bytes])
        : bytes;
    assertDocumentResources(output.length, '文本编码');
    if (output.length === 0) invalid();
    return output;
  }
  const length = 2 + text.length * 2;
  assertDocumentResources(length, '文本编码');
  const output = new Uint8Array(length);
  const littleEndian = source.encoding === 'utf-16le';
  output[0] = littleEndian ? 0xff : 0xfe;
  output[1] = littleEndian ? 0xfe : 0xff;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    output[2 + index * 2] = littleEndian ? unit & 0xff : unit >>> 8;
    output[3 + index * 2] = littleEndian ? unit >>> 8 : unit & 0xff;
  }
  return output;
}

function scalarLength(value: string): number {
  return [...value].length;
}

function codeUnitOffset(text: string, scalarIndex: number): number {
  if (!Number.isInteger(scalarIndex) || scalarIndex < 0) invalid('invalid source offset');
  let count = 0;
  let offset = 0;
  for (const symbol of text) {
    if (count === scalarIndex) return offset;
    offset += symbol.length;
    count += 1;
  }
  if (count === scalarIndex) return text.length;
  return stale('source offset exceeds its length');
}

function sourceByteOffset(source: Source, codeUnitIndex: number): number {
  if (source.encoding === 'utf-8' || source.encoding === 'utf-8-bom')
    return (
      (source.encoding === 'utf-8-bom' ? 3 : 0) +
      utf8ByteLength(source.text.slice(0, codeUnitIndex))
    );
  return 2 + codeUnitIndex * 2;
}

function splitsCrlf(text: string, start: number, end: number): boolean {
  return (
    (start > 0 && text[start - 1] === '\r' && text[start] === '\n') ||
    (end > 0 && text[end - 1] === '\r' && text[end] === '\n')
  );
}

function digest(content: Uint8Array): string {
  return sha256BytesHex(content);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCommands(value: unknown): Array<PatchCommand | ReplaceCommand> {
  assertOfficeControlBudget(value);
  if (!Array.isArray(value) || value.length < 1) invalid();
  const commands: Array<PatchCommand | ReplaceCommand> = [];
  for (const item of value) {
    if (!plainRecord(item) || typeof item['type'] !== 'string') invalid();
    const allowed =
      item['type'] === 'patchSourceRange'
        ? ['type', 'startCharacter', 'endCharacter', 'expectedText', 'replacement']
        : item['type'] === 'replaceSourceText'
          ? ['type', 'find', 'replacement', 'expectedMatches']
          : [];
    if (allowed.length === 0 || Object.keys(item).some((key) => !allowed.includes(key))) invalid();
    if (item['type'] === 'patchSourceRange') {
      if (
        !Number.isInteger(item['startCharacter']) ||
        !Number.isInteger(item['endCharacter']) ||
        typeof item['expectedText'] !== 'string' ||
        typeof item['replacement'] !== 'string' ||
        (item['startCharacter'] as number) < 0 ||
        (item['endCharacter'] as number) < (item['startCharacter'] as number)
      )
        invalid();
      commands.push(item as unknown as PatchCommand);
    } else {
      if (
        typeof item['find'] !== 'string' ||
        typeof item['replacement'] !== 'string' ||
        !Number.isInteger(item['expectedMatches'])
      )
        invalid();
      commands.push(item as unknown as ReplaceCommand);
    }
  }
  return commands;
}

function exactPatches(
  source: Source,
  find: string,
  replacement: string,
  expected: number
): PatchCommand[] {
  if (
    find === '' ||
    find === replacement ||
    !validText(find) ||
    !validText(replacement) ||
    utf8ByteLength(find) > documentByteBudget() ||
    scalarLength(replacement) > 65_536 ||
    !Number.isInteger(expected) ||
    expected < 1
  )
    invalid();
  const patches: PatchCommand[] = [];
  const patchBudget = documentByteBudget();
  let patchBytes = 0;
  let cursor = 0;
  let scalarCursor = 0;
  while (cursor < source.text.length) {
    const start = source.text.indexOf(find, cursor);
    if (start < 0) break;
    const end = start + find.length;
    if (splitsCrlf(source.text, start, end)) invalid('source match splits CRLF');
    const startCharacter = scalarCursor + scalarLength(source.text.slice(cursor, start));
    patchBytes += 128 + utf8ByteLength(find) + utf8ByteLength(replacement);
    if (patchBytes > patchBudget)
      invalid(
        `替换补丁需要 ${patchBytes} 字节，超过本次可用内存预算 ${patchBudget} 字节；原文件未修改。`
      );
    patches.push({
      type: 'patchSourceRange',
      startCharacter,
      endCharacter: startCharacter + scalarLength(find),
      expectedText: find,
      replacement
    });
    cursor = end;
    scalarCursor = startCharacter + scalarLength(find);
  }
  if (patches.length !== expected) stale('source match count changed');
  return patches;
}

export class TextFormatEngine {
  constructor(readonly format: SourceFormat) {}

  capabilities(): Record<string, unknown> {
    return {
      kind: this.format,
      commands: ['patchSourceRange', 'replaceSourceText'],
      editable: true,
      composable: false
    };
  }

  create(title: string, theme: string): TextEngineResult {
    if (theme !== '' || !validText(title)) invalid();
    const document = officeBytes('\n');
    return {
      document,
      metadata: {
        kind: this.format,
        title,
        state: 'created',
        inspect: this.inspect(document).metadata
      }
    };
  }

  inspect(content: Uint8Array): TextEngineResult {
    return this.inspectWindow(content, 0);
  }

  inspectWindow(content: Uint8Array, startCharacter: number): TextEngineResult {
    const source = decodeTextSource(content);
    if (!Number.isInteger(startCharacter) || startCharacter < 0) invalid();
    let characters = 0;
    let lines = 1;
    let previousCr = false;
    let windowStart = source.text.length;
    let windowEnd = source.text.length;
    let offset = 0;
    for (const symbol of source.text) {
      if (characters === startCharacter) windowStart = offset;
      if (characters === startCharacter + 16_000) windowEnd = offset;
      characters += 1;
      if (symbol === '\r' || (symbol === '\n' && !previousCr)) lines += 1;
      previousCr = symbol === '\r';
      offset += symbol.length;
    }
    if (startCharacter > characters) invalid('source offset exceeds its length');
    if (startCharacter === characters) windowStart = source.text.length;
    let next = Math.min(characters, startCharacter + 16_000);
    if (
      windowEnd > windowStart &&
      windowEnd < source.text.length &&
      source.text[windowEnd - 1] === '\r' &&
      source.text[windowEnd] === '\n'
    ) {
      windowEnd += 1;
      next += 1;
    }
    return {
      document: content,
      metadata: {
        kind: this.format,
        encoding: source.encoding,
        text: source.text.slice(windowStart, windowEnd),
        characterCount: characters,
        lineCount: lines,
        startCharacter,
        partial: next < characters,
        nextCharacter: next
      }
    };
  }

  search(content: Uint8Array, find: string): TextEngineResult {
    if (find === '' || !validText(find) || scalarLength(find) > 256) invalid();
    const source = decodeTextSource(content);
    const matches: Array<{ startCharacter: number; endCharacter: number }> = [];
    let count = 0;
    let cursor = 0;
    let scalarCursor = 0;
    let replaceable = true;
    while (cursor < source.text.length) {
      const start = source.text.indexOf(find, cursor);
      if (start < 0) break;
      const end = start + find.length;
      const startCharacter = scalarCursor + scalarLength(source.text.slice(cursor, start));
      count += 1;
      if (matches.length < 100)
        matches.push({ startCharacter, endCharacter: startCharacter + scalarLength(find) });
      if (splitsCrlf(source.text, start, end)) replaceable = false;
      cursor = end;
      scalarCursor = startCharacter + scalarLength(find);
    }
    return {
      document: content,
      metadata: {
        kind: this.format,
        encoding: source.encoding,
        searchOnly: true,
        matchCount: count,
        matches,
        matchesTruncated: count > matches.length,
        replaceable: replaceable && count > 0
      }
    };
  }

  apply(content: Uint8Array, rawCommands: unknown): TextEngineResult {
    const commands = parseCommands(rawCommands);
    const source = decodeTextSource(content);
    let patches: PatchCommand[];
    let replacementShortcut = false;
    if (commands.every((command) => command.type === 'replaceSourceText')) {
      // Resolve every replacement against the same inspected revision. Applying
      // one replacement must not change the meaning of a later find string.
      patches = commands.flatMap((command) => {
        const replacement = command as ReplaceCommand;
        return exactPatches(
          source,
          replacement.find,
          replacement.replacement,
          replacement.expectedMatches
        );
      });
      replacementShortcut = true;
    } else {
      if (commands.some((command) => command.type !== 'patchSourceRange')) invalid();
      patches = commands as PatchCommand[];
    }
    const ordered = [...patches].sort((a, b) => b.startCharacter - a.startCharacter);
    for (let index = 1; index < ordered.length; index += 1) {
      if (
        ordered[index]!.endCharacter > ordered[index - 1]!.startCharacter ||
        ordered[index]!.startCharacter === ordered[index - 1]!.startCharacter
      )
        stale('source patches overlap');
    }
    if (replacementShortcut) {
      const fragments: string[] = [];
      let cursor = 0;
      // All offsets refer to the original revision; encode once instead of
      // repeatedly copying/hashing the entire file for every occurrence.
      let scalarCursor = 0;
      for (const patch of [...ordered].reverse()) {
        const start =
          cursor + codeUnitOffset(source.text.slice(cursor), patch.startCharacter - scalarCursor);
        const end = start + patch.expectedText.length;
        fragments.push(source.text.slice(cursor, start), patch.replacement);
        cursor = end;
        scalarCursor = patch.endCharacter;
      }
      fragments.push(source.text.slice(cursor));
      const output = encodeTextSource(source, fragments.join(''));
      return {
        document: output,
        metadata: {
          ...this.inspect(output).metadata,
          matchCount: patches.length,
          resolvedCommands: patches
        }
      };
    }
    let updated = content;
    const effects: Array<Record<string, unknown>> = [];
    for (const patch of ordered) {
      if (!validText(patch.expectedText) || !validText(patch.replacement)) invalid();
      const current = decodeTextSource(updated);
      const start = codeUnitOffset(current.text, patch.startCharacter);
      const end = codeUnitOffset(current.text, patch.endCharacter);
      if (current.text.slice(start, end) !== patch.expectedText) stale();
      if (splitsCrlf(current.text, start, end)) invalid('source patch splits CRLF');
      const beforeDigest = digest(updated);
      const startByte = sourceByteOffset(current, start);
      const endByte = sourceByteOffset(current, end);
      updated = encodeTextSource(
        current,
        current.text.slice(0, start) + patch.replacement + current.text.slice(end)
      );
      effects.push({
        startCharacter: patch.startCharacter,
        endCharacter: patch.endCharacter,
        startByte,
        endByte,
        encoding: current.encoding,
        beforeDigest,
        afterDigest: digest(updated)
      });
    }
    const metadata = this.inspect(updated).metadata;
    return {
      document: updated,
      metadata: replacementShortcut
        ? { ...metadata, matchCount: patches.length, resolvedCommands: patches }
        : { ...metadata, effects }
    };
  }

  compose(_content: Uint8Array, _plan: unknown): never {
    throw new OfficeError('operationUnsupported', 'compose does not support source documents');
  }

  export(content: Uint8Array): TextEngineResult {
    return this.inspect(content);
  }

  render(content: Uint8Array): Record<string, unknown> {
    return this.inspect(content).metadata;
  }
}
