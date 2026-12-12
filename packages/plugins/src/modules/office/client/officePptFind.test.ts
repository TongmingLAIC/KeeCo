import { expect, it } from 'vitest';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import { countMatches, firstReplaceTarget } from './officePptFind';

function slideWith(text: string, capability = 'editableVerified'): OfficeSlide {
  return {
    slideId: 'slide-1',
    elements: [
      {
        elementId: 'shape-1',
        kind: 'shape',
        name: '标题',
        capability,
        text,
        paragraphs: [{ paragraphId: 'p1', text }]
      }
    ]
  };
}

it('counts non-overlapping matches inside one paragraph', () => {
  expect(countMatches([slideWith('记录记录')], '记录')).toEqual({ matchCount: 2, unsafe: false });
  expect(countMatches([slideWith('aaaaa')], 'aa')).toEqual({ matchCount: 2, unsafe: false });
});

it('ignores an empty query and paragraph breaks', () => {
  expect(countMatches([slideWith('记录')], '')).toEqual({ matchCount: 0, unsafe: false });
  expect(countMatches([slideWith('记录')], '记\n录')).toEqual({ matchCount: 0, unsafe: false });
});

it('marks matches inside a locked element unsafe', () => {
  expect(countMatches([slideWith('记录', 'locked')], '记录')).toEqual({
    matchCount: 1,
    unsafe: true
  });
});

it('marks a match that ends inside a decomposed grapheme cluster unsafe', () => {
  // "café" with a combining acute accent: 'e' alone splits the e + U+0301 cluster.
  // The kernel's assertGraphemeBoundary rejects this endpoint, so the whole
  // replace-all transaction fails. The UI must treat it the same way.
  expect(countMatches([slideWith('cafe\u0301')], 'e')).toEqual({ matchCount: 1, unsafe: true });
});

it('keeps matches that sit on grapheme boundaries safe', () => {
  expect(countMatches([slideWith('cafe\u0301')], 'caf')).toEqual({
    matchCount: 1,
    unsafe: false
  });
});

it('marks matches that start or end inside a ZWJ emoji sequence unsafe', () => {
  // 👩‍👩‍👧 is a single grapheme built from five scalars joined by ZWJ.
  const family = 'a\u{1F469}\u200D\u{1F469}\u200D\u{1F467}b';
  // Ends inside the cluster.
  expect(countMatches([slideWith(family)], '\u{1F469}')).toEqual({
    matchCount: 2,
    unsafe: true
  });
  // Starts inside the cluster while ending on a grapheme boundary.
  expect(countMatches([slideWith(family)], '\u{1F467}')).toEqual({
    matchCount: 1,
    unsafe: true
  });
  expect(countMatches([slideWith(family)], 'b')).toEqual({ matchCount: 1, unsafe: false });
});

it('marks lone-surrogate matches that split a supplementary character unsafe', () => {
  expect(countMatches([slideWith('\u{1F600}')], '\uD83D')).toEqual({
    matchCount: 1,
    unsafe: true
  });
  expect(countMatches([slideWith('\u{1F600}')], '\uDE00')).toEqual({
    matchCount: 1,
    unsafe: true
  });
  expect(countMatches([slideWith('\u{10437}a')], '\uDC37a')).toEqual({
    matchCount: 1,
    unsafe: true
  });
  expect(countMatches([slideWith('\u{1F600}')], '\u{1F600}')).toEqual({
    matchCount: 1,
    unsafe: false
  });
});

it('keeps Unicode 17 combining marks aligned with the kernel segmenter', () => {
  expect(countMatches([slideWith('a\u1ACF')], 'a')).toEqual({ matchCount: 1, unsafe: true });
  expect(countMatches([slideWith('a\u1ACF')], 'a\u1ACF')).toEqual({
    matchCount: 1,
    unsafe: false
  });
});

it('counts dense matches across supplementary and combining characters', () => {
  const fragment = '\u{1F600}e\u0301';
  const text = fragment.repeat(10_000);
  expect(countMatches([slideWith(text)], fragment)).toEqual({
    matchCount: 10_000,
    unsafe: false
  });
  expect(countMatches([slideWith(text)], 'e')).toEqual({
    matchCount: 10_000,
    unsafe: true
  });
});

it('locates the first unambiguous replacement target', () => {
  expect(firstReplaceTarget([slideWith('本周记录')], '记录')).toEqual({
    elementId: 'shape-1',
    paragraphId: 'p1',
    ambiguous: false,
    unsafe: false
  });
  // Two occurrences in one paragraph: the kernel rejects an ambiguous replaceText.
  expect(firstReplaceTarget([slideWith('记录记录')], '记录')).toEqual({
    elementId: 'shape-1',
    paragraphId: 'p1',
    ambiguous: true,
    unsafe: false
  });
  // A locked object is never a safe target.
  expect(firstReplaceTarget([slideWith('记录', 'locked')], '记录')).toEqual({
    elementId: 'shape-1',
    paragraphId: 'p1',
    ambiguous: false,
    unsafe: true
  });
  // Splitting a grapheme cluster is unsafe even in editable text.
  expect(firstReplaceTarget([slideWith('cafe\u0301')], 'e')).toEqual({
    elementId: 'shape-1',
    paragraphId: 'p1',
    ambiguous: false,
    unsafe: true
  });
});

it('skips paragraphs without the query and reports nothing when absent', () => {
  const twoParagraphs: OfficeSlide = {
    slideId: 'slide-1',
    elements: [
      {
        elementId: 'shape-1',
        kind: 'shape',
        name: '正文',
        capability: 'editableVerified',
        text: '无关文字\n第二段记录',
        paragraphs: [
          { paragraphId: 'p1', text: '无关文字' },
          { paragraphId: 'p2', text: '第二段记录' }
        ]
      }
    ]
  };
  expect(firstReplaceTarget([twoParagraphs], '记录')).toEqual({
    elementId: 'shape-1',
    paragraphId: 'p2',
    ambiguous: false,
    unsafe: false
  });
  expect(firstReplaceTarget([twoParagraphs], '缺失')).toBeUndefined();
  expect(firstReplaceTarget([twoParagraphs], '')).toBeUndefined();
  expect(firstReplaceTarget([twoParagraphs], '记\n录')).toBeUndefined();
});
