import { expect, it } from 'vitest';
import { boundedUtf16 } from '../packages/plugins/src/modules/external-agents/bounded-utf16.js';

const emoji = '\u{1F600}';

it('keeps a whole emoji when the budget ends on its first code unit', () => {
  expect(boundedUtf16(`a${emoji}x`, 2)).toBe('a');
  expect(boundedUtf16(`${emoji}x`, 2)).toBe(emoji);
});

it('still stringifies structured activity fields', () => {
  expect(boundedUtf16({ ok: true }, 20)).toBe('{"ok":true}');
});
