import { describe, expect, it } from 'vitest';
import { materialExcerpt } from '../packages/plugins/src/modules/sessions/service/src/material-excerpt.ts';

describe('materialExcerpt', () => {
  it('keeps a match whose case folding is longer than the source character', () => {
    const text = `${'İ'.repeat(100)}X`;
    expect(materialExcerpt(text, 'x')).toContain('X');
  });

  it('keeps the window around an ordinary match', () => {
    expect(materialExcerpt('abcdefghij', 'def')).toContain('def');
    expect(materialExcerpt(`${'a'.repeat(100)}X`, 'x')).toBe(`…${'a'.repeat(80)}X`);
    expect(materialExcerpt('plain text', 'missing')).toBe('plain text');
  });
});
