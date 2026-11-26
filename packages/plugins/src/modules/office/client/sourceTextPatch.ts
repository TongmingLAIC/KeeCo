import type { OfficeCommand } from '@keeco/shared/api/types/office';
import { officeTextPatch } from './officeTextEdit';

/** The textarea API normalizes CRLF/CR to LF. Keep a scalar-boundary map back
 * to the authoritative source so untouched line endings never enter a patch. */
export function sourceEditorText(source: string): string {
  return source.replace(/\r\n|\r/g, '\n');
}

function rawScalarBoundaries(source: string): number[] {
  const raw = [...source];
  const boundaries = [0];
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] === '\r' && raw[index + 1] === '\n') index++;
    boundaries.push(index + 1);
  }
  return boundaries;
}

export function sourceTextSelection(
  source: string,
  sourceOffset: number,
  startUtf16: number,
  endUtf16: number
): { startCharacter: number; endCharacter: number; text: string } | undefined {
  const normalized = sourceEditorText(source);
  if (startUtf16 < 0 || endUtf16 <= startUtf16 || endUtf16 > normalized.length) return undefined;
  const splitsSurrogate = (offset: number) =>
    offset > 0 &&
    offset < normalized.length &&
    normalized.charCodeAt(offset - 1) >= 0xd800 &&
    normalized.charCodeAt(offset - 1) <= 0xdbff &&
    normalized.charCodeAt(offset) >= 0xdc00 &&
    normalized.charCodeAt(offset) <= 0xdfff;
  if (splitsSurrogate(startUtf16) || splitsSurrogate(endUtf16)) return undefined;
  const startScalar = [...normalized.slice(0, startUtf16)].length;
  const endScalar = [...normalized.slice(0, endUtf16)].length;
  const boundaries = rawScalarBoundaries(source);
  const start = boundaries[startScalar];
  const end = boundaries[endScalar];
  if (start === undefined || end === undefined || end <= start) return undefined;
  return {
    startCharacter: sourceOffset + start,
    endCharacter: sourceOffset + end,
    text: normalized.slice(startUtf16, endUtf16)
  };
}

export function sourceWindowPatch(
  before: string,
  after: string,
  sourceOffset: number
): OfficeCommand | undefined {
  const normalized = sourceEditorText(before);
  if (normalized === after) return undefined;
  const change = officeTextPatch(normalized, after);
  const raw = [...before];
  const boundaries = rawScalarBoundaries(before);
  const start = boundaries[change.range.startScalar];
  const end = boundaries[change.range.endScalar];
  if (start === undefined || end === undefined) throw new Error('源文本位置无法映射');
  const expectedText = raw.slice(start, end).join('');
  const lineEnding =
    expectedText.match(/\r\n|\r|\n/)?.[0] ??
    raw
      .slice(0, start)
      .join('')
      .match(/\r\n|\r|\n/g)
      ?.at(-1) ??
    raw
      .slice(end)
      .join('')
      .match(/\r\n|\r|\n/)?.[0] ??
    '\n';
  return {
    type: 'patchSourceRange',
    startCharacter: sourceOffset + start,
    endCharacter: sourceOffset + end,
    expectedText,
    replacement: change.text.replace(/\n/g, lineEnding)
  };
}
