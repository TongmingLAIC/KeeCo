import { expect, it } from 'vitest';
import { clip } from '../src/client/shared/pluginUI/callValues.js';

const emoji = '\u{1F600}';

it('keeps a short call value and still shortens plain text', () => {
  expect(clip('hello', 10)).toBe('hello');
  expect(clip('hello world', 6)).toBe('hello…');
});

it('does not leave a lone surrogate when a call value is shortened', () => {
  const text = clip(`a${emoji}x`, 3);
  expect(text).toBe('a…');
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});
