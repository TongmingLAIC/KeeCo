import { expect, it } from 'vitest';
import {
  reviewScopeValid,
  scopesAuthorize,
  type ReviewScope
} from '../../packages/plugins/src/modules/office/service/src/review-scope.js';
import {
  pptxTextBatchCoverage,
  selectedPptxMetadata
} from '../../packages/plugins/src/modules/office/service/src/pptx-selection.js';
const scope: ReviewScope = {
  documentId: 'deck',
  version: 1,
  digest: 'a'.repeat(64),
  format: 'pptx',
  slideId: 'slide',
  elementId: 'shape',
  startCharacter: 2,
  endCharacter: 4
};

it('authorizes every command beyond 100 and still rejects an out-of-scope tail', () => {
  const slideScope: ReviewScope = {
    documentId: 'deck',
    version: 1,
    digest: 'a'.repeat(64),
    format: 'pptx',
    slideId: 'slide'
  };
  const commands = Array.from({ length: 101 }, () => ({
    type: 'setNotes',
    slideId: 'slide',
    text: '备注'
  }));
  expect(scopesAuthorize([slideScope], 'deck', 'transact', commands)).toBe(true);
  expect(
    scopesAuthorize([slideScope], 'deck', 'transact', [
      ...commands,
      { type: 'setNotes', slideId: 'outside', text: '不得保存' }
    ])
  ).toBe(false);
});
const metadata = {
  protocolVersion: 1,
  secret: 'deck notes',
  slides: [
    {
      slideId: 'slide',
      notes: 'secret',
      elements: [
        {
          elementId: 'shape',
          name: 'private name',
          text: 'A😀重点尾\n次段尾',
          paragraphs: [
            { paragraphId: 'p1', text: 'A😀重点尾', runs: ['private'] },
            { paragraphId: 'p2', text: '次段尾' }
          ]
        },
        { elementId: 'other', text: 'private sibling', paragraphs: [] }
      ]
    }
  ]
};
const command = (
  startScalar = 2,
  endScalar = 4,
  text = '改',
  paragraphId = 'p1',
  expectedText = '重点'
) => ({
  type: 'replaceTextRange',
  elementId: 'shape',
  paragraphId,
  range: { startScalar, endScalar },
  expectedText,
  text
});
it('accepts only element-bound nonempty scalar text grants and denies whole-slide render', () => {
  expect(reviewScopeValid(scope)).toBe(true);
  expect(reviewScopeValid(omitScope(scope, 'elementId'))).toBe(false);
  expect(reviewScopeValid(omitScope(scope, 'slideId'))).toBe(false);
  for (const patch of [{ startCharacter: 4 }, { startCharacter: 1.5 }, { endCharacter: -1 }])
    expect(reviewScopeValid({ ...scope, ...patch })).toBe(false);
  expect(scopesAuthorize([scope], 'deck', 'render', [], undefined, 'slide')).toBe(false);
  for (const type of [
    'setTextBody',
    'setTransform',
    'deleteElement',
    'replaceAllText',
    'setElementStyle'
  ])
    expect(scopesAuthorize([scope], 'deck', 'transact', [{ type, elementId: 'shape' }])).toBe(
      false
    );
});
it('requires a slide or whole document to create a sibling and allows row edits on the selected table', () => {
  const elementScope = omitScope(omitScope(scope, 'startCharacter'), 'endCharacter');
  const slideScope = omitScope(elementScope, 'elementId');
  const deckScope = omitScope(slideScope, 'slideId');
  const copy = { type: 'duplicateElement', elementId: 'shape', clientRef: 'copy' };
  for (const operation of ['transact', 'propose'] as const) {
    expect(scopesAuthorize([elementScope], 'deck', operation, [copy])).toBe(false);
    expect(scopesAuthorize([slideScope], 'deck', operation, [copy])).toBe(true);
    expect(scopesAuthorize([deckScope], 'deck', operation, [copy])).toBe(true);
    const lum = { type: 'setPictureLum', elementId: 'shape', brightness: 10, contrast: -5 };
    expect(scopesAuthorize([elementScope], 'deck', operation, [lum])).toBe(true);
    expect(
      scopesAuthorize([elementScope], 'deck', operation, [{ ...lum, elementId: 'other' }])
    ).toBe(false);
    for (const type of ['insertTableRow', 'deleteTableRow']) {
      const row = { type, elementId: 'shape', row: 0 };
      expect(scopesAuthorize([elementScope], 'deck', operation, [row])).toBe(true);
      expect(
        scopesAuthorize([elementScope], 'deck', operation, [{ ...row, elementId: 'other' }])
      ).toBe(false);
      expect(scopesAuthorize([scope], 'deck', operation, [row])).toBe(false);
    }
  }
});

it('discloses selected scalars and native paragraph ranges, not runs, notes or sibling objects', () => {
  const selected = selectedPptxMetadata(metadata, [scope]);
  expect(selected).toEqual({
    protocolVersion: 1,
    partial: true,
    slides: [
      {
        slideId: 'slide',
        elements: [
          {
            elementId: 'shape',
            textRanges: [
              {
                paragraphId: 'p1',
                startCharacter: 2,
                endCharacter: 4,
                startScalar: 2,
                endScalar: 4,
                text: '重点'
              }
            ]
          }
        ]
      }
    ]
  });
  expect(selectedPptxMetadata(selected, [scope])).toEqual(selected);
  expect(selectedPptxMetadata(metadata, [{ ...scope, endCharacter: 99 }])).toBeUndefined();
  expect(
    selectedPptxMetadata(metadata, [{ ...scope, startCharacter: 3, endCharacter: 8 }])
  ).toMatchObject({
    slides: [
      {
        elements: [
          {
            textRanges: [
              { paragraphId: 'p1', text: '点尾', startScalar: 3, endScalar: 5 },
              { paragraphId: 'p2', text: '次段', startScalar: 0, endScalar: 2 }
            ]
          }
        ]
      }
    ]
  });
});
it('authorizes exact native edits but rejects forged paragraphs, offsets, expected text and cross-object edits', () => {
  expect(pptxTextBatchCoverage(metadata, [scope], [command()])).toEqual([scope]);
  for (const cmd of [
    command(1, 4, '坏', 'p1', '😀重点'),
    command(2, 5, '坏', 'p1', '重点尾'),
    command(0, 2, '坏', 'p2', '次段'),
    command(2, 4, '坏', 'invented'),
    { ...command(), elementId: 'other' },
    command(2, 4, '坏', 'p1', '伪造'),
    command(2.1, 4)
  ])
    expect(pptxTextBatchCoverage(metadata, [scope], [cmd])).toBeUndefined();
  expect(
    pptxTextBatchCoverage(metadata, [scope], [{ type: 'setTextBody', elementId: 'shape' }])
  ).toBeUndefined();
});
it('authorizes baseline changes only when their exact flat text range stays inside the grant', () => {
  const styleRange = {
    type: 'setTextRangeStyle',
    elementId: 'shape',
    range: { startScalar: 2, endScalar: 4 },
    expectedText: '重点',
    baseline: 30000
  };
  expect(pptxTextBatchCoverage(metadata, [scope], [styleRange])).toEqual([scope]);
  expect(
    pptxTextBatchCoverage(
      metadata,
      [scope],
      [{ ...styleRange, range: { startScalar: 1, endScalar: 4 }, expectedText: '😀重点' }]
    )
  ).toBeUndefined();
  expect(metadata.slides[0]!.elements[0]!.text).toBe('A😀重点尾\n次段尾');
});
it('tracks shortened ranges across sequential commands without granting the former neighbour', () => {
  expect(
    pptxTextBatchCoverage(metadata, [scope], [command(), command(2, 3, '✅', 'p1', '改')])
  ).toEqual([scope]);
  expect(
    pptxTextBatchCoverage(metadata, [scope], [command(), command(3, 4, '坏', 'p1', '尾')])
  ).toBeUndefined();
  const second = { ...scope, startCharacter: 6, endCharacter: 8 };
  expect(
    pptxTextBatchCoverage(metadata, [scope, second], [command(), command(0, 2, '新', 'p2', '次段')])
  ).toEqual([scope, second]);
  expect(metadata.slides[0]!.elements[0]!.text).toBe('A😀重点尾\n次段尾');
});
it('a fully deleted selection owns only its insertion point, including offset zero', () => {
  const first = { ...scope, startCharacter: 0, endCharacter: 2 };
  expect(
    pptxTextBatchCoverage(
      metadata,
      [first],
      [command(0, 2, '', 'p1', 'A😀'), command(0, 0, '新', 'p1', '')]
    )
  ).toEqual([first]);
  expect(
    pptxTextBatchCoverage(
      metadata,
      [first],
      [command(0, 2, '', 'p1', 'A😀'), command(0, 1, '坏', 'p1', '重')]
    )
  ).toBeUndefined();
});

it('does not let a whole-slide grant authorize foreign elements in mixed text batches', () => {
  const slideScope = {
    ...omitScope(scope, 'elementId'),
    slideId: 'elsewhere',
    startCharacter: 0,
    endCharacter: 0
  };
  expect(
    pptxTextBatchCoverage(
      metadata,
      [scope, slideScope],
      [command(), { type: 'deleteElement', elementId: 'other' }]
    )
  ).toBeUndefined();
  expect(
    pptxTextBatchCoverage(metadata, [{ ...scope, format: 'docx' }], [command()])
  ).toBeUndefined();
});

it('retains whole-slide authority for non-text objects alongside a text range', () => {
  const fullSlide = { ...omitScope(scope, 'elementId'), startCharacter: 0, endCharacter: 0 };
  const withPicture = {
    slides: [
      {
        ...metadata.slides[0]!,
        elements: [...metadata.slides[0]!.elements, { elementId: 'picture', kind: 'picture' }]
      }
    ]
  };
  expect(
    pptxTextBatchCoverage(
      withPicture,
      [scope, fullSlide],
      [command(), { type: 'deleteElement', elementId: 'picture' }]
    )
  ).toEqual([scope, fullSlide]);
});

function omitScope(
  scope: ReviewScope,
  ...keys: Array<'elementId' | 'slideId' | 'blockId' | 'startCharacter' | 'endCharacter'>
): ReviewScope {
  const result = { ...scope };
  for (const key of keys) delete result[key];
  return result;
}
