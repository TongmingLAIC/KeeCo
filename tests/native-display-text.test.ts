import { expect, it } from 'vitest';
import { nativeDisplayText } from '../packages/plugins/src/modules/external-agents/native-display-text.js';

const emoji = '\u{1F600}';

it('keeps a whole emoji and still strips control characters', () => {
  expect(nativeDisplayText(`${emoji}x`, 2)).toBe(emoji);
  expect(nativeDisplayText('a\u0000b', 10)).toBe('a b');
});

it('does not leave a lone surrogate when native history is shortened', () => {
  const text = nativeDisplayText(`a${emoji}x`, 2);
  expect(text).toBe('a');
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});
