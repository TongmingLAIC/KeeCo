import { expect, it } from 'vitest';
import { truncateText } from '../packages/contracts/src/utf8.js';

// Matches only UNPAIRED surrogate halves; a well-formed emoji's code units
// legitimately sit in D800-DFFF, so a plain range check would flag every
// astral character.
const LONE_SURROGATE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

it('returns text within the limit unchanged', () => {
  expect(truncateText('会话标题', 120)).toBe('会话标题');
  expect(truncateText('ab', 2)).toBe('ab');
  expect(truncateText(`${'a'.repeat(118)}🚀`, 120)).toBe(`${'a'.repeat(118)}🚀`);
});

it('returns an empty string for a non-positive limit', () => {
  expect(truncateText('abc', 0)).toBe('');
  expect(truncateText('abc', -1)).toBe('');
});

it('cuts plain text to the limit', () => {
  expect(truncateText('abcdef', 3)).toBe('abc');
});

it('flags genuinely unpaired surrogates without tripping on whole emoji', () => {
  expect(LONE_SURROGATE.test('a\uD83D')).toBe(true);
  expect(LONE_SURROGATE.test('\uDE80b')).toBe(true);
  expect(LONE_SURROGATE.test('🚀')).toBe(false);
});

it('drops the whole surrogate pair when the cut falls inside an emoji', () => {
  const cut = truncateText(`${'a'.repeat(119)}🚀tail`, 120);
  expect(cut).toBe('a'.repeat(119));
  expect(cut.length).toBe(119);
  expect(LONE_SURROGATE.test(cut)).toBe(false);
});

it('keeps an emoji that fits entirely inside the limit', () => {
  const cut = truncateText(`${'a'.repeat(118)}🚀tail`, 120);
  expect(cut).toBe(`${'a'.repeat(118)}🚀`);
  expect(cut.length).toBe(120);
  expect(LONE_SURROGATE.test(cut)).toBe(false);
});

it('does not split astral characters beyond the BMP emoji range', () => {
  const cut = truncateText(`文`.repeat(119) + '\u{20000}余文', 120);
  expect(cut).toBe('文'.repeat(119));
  expect(LONE_SURROGATE.test(cut)).toBe(false);
});
