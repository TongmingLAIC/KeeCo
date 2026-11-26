import { describe, expect, it } from 'vitest';
import { mergeTextDraft } from './mergeTextDraft';

describe('mergeTextDraft', () => {
  it('merges separate edits and insertions without losing either writer', () => {
    expect(mergeTextDraft('one\ntwo\nthree', 'ONE\ntwo\nthree', 'one\ntwo\nTHREE')).toEqual({
      text: 'ONE\ntwo\nTHREE',
      conflict: false
    });
    expect(mergeTextDraft('abc', 'Xabc', 'abcY')).toEqual({ text: 'XabcY', conflict: false });
  });
  it('detects conflicting replacements, deletion and simultaneous insertion', () => {
    expect(mergeTextDraft('abc', 'axc', 'ayc').conflict).toBe(true);
    expect(mergeTextDraft('abc', 'ac', 'ayc').conflict).toBe(true);
    expect(mergeTextDraft('abc', 'aXbc', 'aYbc').conflict).toBe(true);
    expect(mergeTextDraft('abc', 'axc', 'axc')).toEqual({ text: 'axc', conflict: false });
  });
  it('keeps an insertion immediately before a separately replaced range', () => {
    expect(mergeTextDraft('abc', 'aXbc', 'aYc')).toEqual({ text: 'aXYc', conflict: false });
    expect(mergeTextDraft('abc', 'aYc', 'aXbc')).toEqual({ text: 'aXYc', conflict: false });
  });
});
