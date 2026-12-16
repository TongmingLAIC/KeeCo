import { expect, it } from 'vitest';
import { conciseHomeText } from '../src/client/app/desktop/homeOverviewData.js';

const emoji = '\u{1F600}';

it('shortens ordinary text to the requested width', () => {
  expect(conciseHomeText('hello world', 6)).toBe('hello…');
});

it('does not leave a lone surrogate when a home excerpt is shortened', () => {
  const text = conciseHomeText(`a${emoji}bc`, 3);
  expect(text).toBe('a…');
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});
