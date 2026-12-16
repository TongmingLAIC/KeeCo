import { expect, it } from 'vitest';
import { titlePromptExcerpt } from '../packages/execution-plane/src/session-title-excerpt.js';

it('keeps a short title prompt', () => {
  expect(titlePromptExcerpt('季度复盘', 10)).toBe('季度复盘');
});

it('does not end a title prompt excerpt on a zero-width joiner', () => {
  expect(titlePromptExcerpt('👨‍👩‍👧‍👦标题', 2)).toBe('👨…');
  expect(titlePromptExcerpt('abcdef', 3)).toBe('abc…');
});
