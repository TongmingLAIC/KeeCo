import { expect, it } from 'vitest';
import { boundedText } from '../packages/highlights/src/bounded-text.js';

const emoji = '\u{1F600}';

it('does not store a lone surrogate when a highlight title cuts an emoji', () => {
  const clipped = boundedText(`${emoji}x`, 2);
  expect(clipped).toBe('…');
  expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

it('keeps the emoji when the cut falls after the pair', () => {
  expect(boundedText(`${emoji}${emoji}`, 3)).toBe(`${emoji}…`);
});

it('clips plain text to the same width as before', () => {
  expect(boundedText('hello', 4)).toBe('hel…');
  expect(boundedText('hello', 5)).toBe('hello');
});
