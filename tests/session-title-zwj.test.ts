import { expect, it } from 'vitest';
import { deriveSessionTitle } from '../packages/plugins/src/modules/sessions/service/src/title.js';

it('keeps a joined emoji in the derived session title', () => {
  expect(deriveSessionTitle('你好 👨‍👩‍👧‍👦 标题')).toBe('你好 👨‍👩‍👧‍👦 标题');
});

it('keeps a zero-width non-joiner inside a word', () => {
  expect(deriveSessionTitle('می‌روم')).toBe('می‌روم');
});

it('still turns a zero-width space and a newline into a single space', () => {
  expect(deriveSessionTitle('帮我\n\t写一份\u200b复盘')).toBe('帮我 写一份 复盘');
});
