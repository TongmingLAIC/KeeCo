import { expect, it } from 'vitest';
import { shortenToolResultText } from '../packages/execution-plane/src/harness/tool-result-excerpt.js';

const emoji = '\u{1F600}';

it('keeps a tool result that already fits', () => {
  expect(shortenToolResultText('complete')).toBe('complete');
});

it('does not leave a lone surrogate at either end of a shortened tool result', () => {
  const head = `${'a'.repeat(1999)}${emoji}`;
  const text = shortenToolResultText(head + 'b'.repeat(3000));
  expect(text.startsWith(`${'a'.repeat(1999)}\n…[`)).toBe(true);
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

  const tail = `${'a'.repeat(3999)}${emoji}${'b'.repeat(999)}`;
  const shortened = shortenToolResultText(tail);
  expect(shortened.endsWith('b'.repeat(999))).toBe(true);
  expect(shortened).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});
