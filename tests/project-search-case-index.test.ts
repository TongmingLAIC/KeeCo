import { describe, expect, it } from 'vitest';
import { foldedIndexOf } from '../packages/plugins/src/modules/sessions/service/src/folded-index.js';

describe('foldedIndexOf', () => {
  it('maps a match that case-folding shifts past the original string', () => {
    expect(foldedIndexOf('İX', 'x')).toBe(1);
    expect('İX'[foldedIndexOf('İX', 'x')]).toBe('X');
  });

  it('keeps ordinary case-insensitive indexes', () => {
    expect(foldedIndexOf('Hello World', 'world')).toBe(6);
    expect(foldedIndexOf('xx', 'x', 1)).toBe(1);
    expect(foldedIndexOf('abc', 'z')).toBe(-1);
  });
});
