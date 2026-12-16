import { expect, it } from 'vitest';
import { clip } from '../packages/agent-runtime/src/execution/process-lifecycle.js';

const emoji = '\u{1F600}';

it('keeps an emoji whole when a diagnostic clip would split it', () => {
  const clipped = clip(`${emoji}x`, 2);
  expect(clipped).toBe('…');
  expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

it('keeps a complete emoji when the cut falls after the pair', () => {
  expect(clip(`${emoji}${emoji}`, 3)).toBe(`${emoji}…`);
});

it('still clips plain text to the same width', () => {
  expect(clip('hello', 4)).toBe('hel…');
});
