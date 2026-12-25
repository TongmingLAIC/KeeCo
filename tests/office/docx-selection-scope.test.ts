import { expect, it } from 'vitest';
import {
  scopesAuthorize,
  selectedDocxMetadata,
  reviewScopeValid,
  type ReviewScope
} from '../../packages/office/src/review-scope.js';
const scope: ReviewScope = {
  documentId: 'word',
  version: 1,
  digest: 'a'.repeat(64),
  format: 'docx',
  blockId: 'p1',
  startCharacter: 2,
  endCharacter: 4
};
const allows = (scopes: ReviewScope[], commands: Parameters<typeof scopesAuthorize>[3]) =>
  scopesAuthorize(scopes, 'word', 'transact', commands);
it('validates ranged Word grants without granting unnamed blocks or reverse ranges', () => {
  expect(reviewScopeValid(scope)).toBe(true);
  expect(reviewScopeValid(omitScope(scope, 'blockId'))).toBe(false);
  expect(reviewScopeValid({ ...scope, startCharacter: 4 })).toBe(false);
  expect(reviewScopeValid({ ...scope, startCharacter: 1.5 })).toBe(false);
});
it('moves another selected interval after an earlier edit, without granting the gap', () => {
  const second = { ...scope, startCharacter: 7, endCharacter: 9 };
  const edit = { type: 'replaceTextRange', blockId: 'p1', start: 2, count: 2, text: 'A' };
  expect(
    allows(
      [scope, second],
      [edit, { ...{ type: 'setRunStyle', blockId: 'p1', start: 6, count: 2, bold: true } }]
    )
  ).toBe(true);
  expect(
    allows(
      [scope, second],
      [edit, { ...{ type: 'setRunStyle', blockId: 'p1', start: 7, count: 2, bold: true } }]
    )
  ).toBe(false);
  expect(
    allows(
      [scope, second],
      [edit, { ...{ type: 'setRunStyle', blockId: 'p1', start: 3, count: 1, bold: true } }]
    )
  ).toBe(false);
});
it('a deleted range owns only its insertion point, never a whole paragraph', () => {
  const zero = { ...scope, startCharacter: 0, endCharacter: 2 };
  const remove = { type: 'replaceTextRange', blockId: 'p1', start: 0, count: 2, text: '' };
  expect(
    allows(
      [zero],
      [
        remove,
        { type: 'replaceTextRange', blockId: 'p1', start: 0, count: 0, text: '😀' },
        { ...{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 1, bold: true } }
      ]
    )
  ).toBe(true);
  expect(allows([zero], [remove, { ...{ type: 'setRunStyle', blockId: 'p1', bold: true } }])).toBe(
    false
  );
  expect(
    allows(
      [zero],
      [remove, { type: 'replaceTextRange', blockId: 'p1', start: 0, count: 1, text: 'bad' }]
    )
  ).toBe(false);
});
it('cropping is idempotent for multiple ranges and discards full runs and image text', () => {
  const scopes = [scope, { ...scope, startCharacter: 5, endCharacter: 7 }];
  const metadata = {
    kind: 'docx',
    blocks: [
      {
        blockId: 'p1',
        text: 'A😀重点隔另一处',
        runs: [{ text: 'private runs' }],
        images: [{ textOffset: 3, alt: 'private image' }]
      }
    ]
  };
  const result = selectedDocxMetadata(metadata, scopes)!;
  expect(result.blocks).toMatchObject([
    { text: '重点', imageBoundaries: [3] },
    { text: '另一', imageBoundaries: [] }
  ]);
  expect(selectedDocxMetadata(result, scopes)).toEqual(result);
  expect(JSON.stringify(result)).not.toContain('private');
  expect(selectedDocxMetadata(metadata, [{ ...scope, endCharacter: 99 }])).toBeUndefined();
});

it('authorizes a bookmark only inside the selected text, including a caret at its edge', () => {
  const bookmark = (start: number, count: number) => ({
    type: 'setBookmark',
    blockId: 'p1',
    start,
    count,
    expectedText: '文'.repeat(count),
    name: 'Mark1'
  });
  expect(allows([scope], [bookmark(2, 2)])).toBe(true);
  expect(allows([scope], [bookmark(2, 0)])).toBe(true);
  expect(allows([scope], [bookmark(4, 0)])).toBe(true);
  expect(allows([scope], [bookmark(1, 1)])).toBe(false);
  expect(allows([scope], [bookmark(3, 2)])).toBe(false);
  expect(allows([scope], [{ ...bookmark(2, 2), blockId: 'p2' }])).toBe(false);
});

it('does not let selected-paragraph grants delete structural boundaries across paragraphs', () => {
  const command = {
    type: 'deleteParagraphRange',
    ranges: [
      { blockId: 'p1', start: 2, end: 4, expectedText: '文本内容' },
      { blockId: 'p2', start: 0, end: 2, expectedText: '第二段' }
    ]
  };
  expect(
    allows([scope, { ...scope, blockId: 'p2', startCharacter: 0, endCharacter: 2 }], [command])
  ).toBe(false);
  expect(
    allows(
      [
        omitScope(scope, 'startCharacter', 'endCharacter'),
        { ...omitScope(scope, 'startCharacter', 'endCharacter'), blockId: 'p2' }
      ],
      [command]
    )
  ).toBe(false);
});

it('does not widen character grants to permit cross-paragraph replacement', () => {
  expect(
    allows(
      [scope, { ...scope, blockId: 'p2', startCharacter: 0, endCharacter: 2 }],
      [
        {
          ...{
            type: 'replaceParagraphRange',
            text: '替换',
            ranges: [
              { blockId: 'p1', start: 2, end: 4, expectedText: '文本内容' },
              { blockId: 'p2', start: 0, end: 2, expectedText: '第二段' }
            ]
          }
        }
      ]
    )
  ).toBe(false);
});

function omitScope(
  scope: ReviewScope,
  ...keys: Array<'elementId' | 'slideId' | 'blockId' | 'startCharacter' | 'endCharacter'>
): ReviewScope {
  const result = { ...scope };
  for (const key of keys) delete result[key];
  return result;
}
