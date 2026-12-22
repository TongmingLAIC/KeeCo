import { expect, it } from 'vitest';
import type { DocxBlock, OfficeCommand } from '@keeco/shared/api/types/office';
import { stageWordCommands, wordDraftBlock, wordStructuralDraft } from './officeWordEditing';

const block: DocxBlock = {
  blockId: 'p1',
  type: 'paragraph',
  text: 'A😀',
  textBaseFormat: { fontSizePt: 11 },
  runs: [
    { text: 'A', format: { bold: true } },
    { text: '😀', format: { italic: true } }
  ]
};
const characters = (value: DocxBlock) =>
  value.runs?.flatMap((run) => [...run.text].map((text) => ({ text, ...run.format })));
const body = (text: string): OfficeCommand => ({ type: 'setTextBody', blockId: 'p1', text });
const bold: OfficeCommand = { type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, bold: true };

it('preserves text/style order while coalescing repeated typing after a selection format', () => {
  let staged = stageWordCommands({}, 'block:p1', [body('A😀重点')], 'A😀重点');
  staged = stageWordCommands(staged, 'run:p1:2:2:bold', [bold]);
  staged = stageWordCommands(staged, 'block:p1', [body('A😀新重点')], 'A😀新重点');
  staged = stageWordCommands(staged, 'block:p1', [body('A😀新新重点')], 'A😀新新重点');
  expect(Object.values(staged).flat()).toEqual([body('A😀重点'), bold, body('A😀新新重点')]);
  const preview = wordDraftBlock(block, staged);
  expect(preview.text).toBe('A😀新新重点');
  expect(characters(preview)).toEqual([
    { text: 'A', bold: true },
    { text: '😀', italic: true },
    { text: '新', italic: true },
    { text: '新', italic: true },
    { text: '重', italic: true, bold: true },
    { text: '点', italic: true, bold: true }
  ]);
});

it('retains a previous style when text was inserted under it before the same control changed', () => {
  const on = { type: 'setRunStyle', blockId: 'p1', bold: true };
  const off = { ...on, bold: false };
  let staged = stageWordCommands({}, 'run:p1:bold', [on]);
  staged = stageWordCommands(staged, 'block:p1', [body('A😀续写')], 'A😀续写');
  staged = stageWordCommands(staged, 'run:p1:bold', [off]);
  expect(Object.values(staged).flat()).toEqual([on, body('A😀续写'), off]);
  expect(characters(wordDraftBlock(block, staged))?.every((char) => !char.bold)).toBe(true);
});

it('returning to the inspected text after a format still stages the actual text reset', () => {
  let staged = stageWordCommands({}, 'block:p1', [body('A😀重点')], 'A😀重点');
  staged = stageWordCommands(staged, 'run:p1:2:2:bold', [bold]);
  staged = stageWordCommands(staged, 'block:p1', [], 'A😀');
  expect(Object.values(staged).flat()).toEqual([body('A😀重点'), bold, body('A😀')]);
  expect(wordDraftBlock(block, staged).text).toBe('A😀');
  expect(stageWordCommands({ 'block:p1': [body('A😀重点')] }, 'block:p1', [], 'A😀')).toEqual({
    'block:p1': []
  });
});

it('moves later segment formatting with edits before an image without borrowing style across the image', () => {
  const mixed: DocxBlock = {
    ...block,
    text: '甲乙',
    textSegments: ['甲', '乙'],
    runs: [
      { text: '甲', format: { bold: true } },
      { text: '乙', format: { italic: true } }
    ]
  };
  const staged = {
    first: [{ type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, underline: true }],
    second: [{ type: 'setTextSegment', blockId: 'p1', segmentIndex: 0, text: '甲😀' }],
    third: [{ type: 'setTextSegment', blockId: 'p1', segmentIndex: 1, text: '新乙' }]
  };
  const preview = wordDraftBlock(mixed, staged);
  expect(preview.textSegments).toEqual(['甲😀', '新乙']);
  expect(characters(preview)).toEqual([
    { text: '甲', bold: true },
    { text: '😀', bold: true },
    { text: '新', italic: true, underline: true },
    { text: '乙', italic: true, underline: true }
  ]);
});

it('preserves paragraph layout without inheriting the first run character style', () => {
  const source: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    text: 'AB',
    format: { bold: true, fontSizePt: 18, align: 'right', firstLineChars: 2 },
    textBaseFormat: { fontSizePt: 10.5 },
    runs: [
      { text: 'A', format: { bold: true, fontSizePt: 18 } },
      { text: 'B', format: {} }
    ]
  };
  const draft = wordDraftBlock(source, {});
  expect(draft.format).toEqual({ fontSizePt: 10.5, align: 'right', firstLineChars: 2 });
  expect(draft.runs).toEqual(source.runs);
});

it('previews a staged paragraph replacement and preserves the earlier text baseline for later typing', () => {
  const source: DocxBlock[] = [
    { ...block, text: 'A😀删除', runs: [{ text: 'A😀删除', format: { bold: true } }] },
    {
      blockId: 'p2',
      type: 'paragraph',
      text: '删除尾部',
      textBaseFormat: { fontSizePt: 12, bold: false },
      runs: [{ text: '删除尾部', format: { italic: true } }]
    }
  ];
  const replacement: OfficeCommand = {
    type: 'replaceParagraphRange',
    text: '中文',
    ranges: [
      { blockId: 'p1', start: 2, end: 5, expectedText: 'A😀删除字' },
      { blockId: 'p2', start: 0, end: 2, expectedText: '删除尾部' }
    ]
  };
  let staged = stageWordCommands({}, 'block:p1', [body('A😀删除字')], 'A😀删除字');
  staged = stageWordCommands(staged, 'word-selection-input:1', [replacement]);
  staged = stageWordCommands(staged, 'block:p1', [body('A😀中文续写尾部')], 'A😀中文续写尾部');
  expect(Object.values(staged).flat()).toEqual([
    body('A😀删除字'),
    replacement,
    body('A😀中文续写尾部')
  ]);
  const draft = wordStructuralDraft(source, staged);
  expect(draft.blocks.map((block) => block.text)).toEqual(['A😀中文尾部']);
  const rendered = wordDraftBlock(draft.blocks[0]!, draft.staged);
  expect(rendered.text).toBe('A😀中文续写尾部');
  expect(characters(rendered)?.slice(-2)).toEqual([
    {
      text: '尾',
      fontSizePt: 12,
      bold: false,
      italic: true,
      underline: false,
      strike: false,
      highlight: 'none',
      verticalAlign: 'baseline'
    },
    {
      text: '部',
      fontSizePt: 12,
      bold: false,
      italic: true,
      underline: false,
      strike: false,
      highlight: 'none',
      verticalAlign: 'baseline'
    }
  ]);
});

it('does not fall back to the first run color on partial reset when textBaseFormat is absent', () => {
  const legacy: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    text: 'AB',
    format: { fontEa: '宋体', textColor: '#FF0000' },
    runs: [
      { text: 'A', format: { textColor: '#FF0000' } },
      { text: 'B', format: { textColor: '#0000FF' } }
    ]
  };
  const draft = wordDraftBlock(legacy, {
    'run:p1:1:1:textColor': [
      { type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, textColor: 'none' }
    ]
  });
  expect(draft.format).toEqual({ fontEa: '宋体' });
  expect(draft.runs).toEqual([
    { text: 'A', format: { textColor: '#FF0000' } },
    { text: 'B', format: {} }
  ]);

  const inheritedLegacy: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    text: 'AB',
    format: { textColor: '#1450B8' },
    runs: [
      { text: 'A', format: {} },
      { text: 'B', format: { textColor: '#FF0000' } }
    ]
  };
  const retained = wordDraftBlock(inheritedLegacy, {
    'run:p1:1:1:textColor': [
      { type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, textColor: 'none' }
    ]
  });
  expect(retained.format).toEqual({ textColor: '#1450B8' });
});

it('folds setTodo commands into the draft checkbox state', () => {
  const add: OfficeCommand = { type: 'setTodo', blockId: 'p1', present: true, checked: false };
  const check: OfficeCommand = { type: 'setTodo', blockId: 'p1', present: true, checked: true };
  const remove: OfficeCommand = { type: 'setTodo', blockId: 'p1', present: false };
  expect(wordDraftBlock(block, { a: [add] }).checkbox).toEqual({ checked: false });
  expect(wordDraftBlock(block, { a: [add, check] }).checkbox).toEqual({ checked: true });
  expect(wordDraftBlock(block, { a: [add, remove] })).not.toHaveProperty('checkbox');
  const original = { ...block, checkbox: { checked: true } };
  expect(wordDraftBlock(original, { a: [remove] })).not.toHaveProperty('checkbox');
  expect(original.checkbox).toEqual({ checked: true });
});

it('drops an inspected checkbox when a staged setTodo removes it', () => {
  const todo: DocxBlock = { ...block, checkbox: { checked: false } };
  const remove: OfficeCommand = { type: 'setTodo', blockId: 'p1', present: false };
  const draft = wordDraftBlock(todo, { a: [remove] });
  // The removal must win over the checkbox the inspected block still carries, or
  // the todo box stays rendered after the user removes it.
  expect(draft.checkbox).toBeUndefined();
  // Under `exactOptionalPropertyTypes`, "removed" means the key is absent rather
  // than present with an `undefined` value.
  expect('checkbox' in draft).toBe(false);
});

it('keeps an inspected checkbox that no staged setTodo touches', () => {
  const todo: DocxBlock = { ...block, checkbox: { checked: true } };
  expect(wordDraftBlock(todo, {}).checkbox).toEqual({ checked: true });
  expect(wordDraftBlock(todo, { a: [body('A😀续写')] }).checkbox).toEqual({ checked: true });
});
