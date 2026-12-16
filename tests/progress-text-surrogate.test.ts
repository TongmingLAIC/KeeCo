import { expect, it } from 'vitest';
import { clipProgressText } from '../packages/plugins/src/modules/knowledge-subscription/engine/progress-text.mjs';

const emoji = '\u{1F600}';

it('keeps a short progress note', () => {
  expect(clipProgressText('生成失败')).toBe('生成失败');
});

it('does not leave a lone surrogate in a shortened progress note', () => {
  const text = clipProgressText(`a${emoji}x`, 3);
  expect(text).toBe('a…');
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});
