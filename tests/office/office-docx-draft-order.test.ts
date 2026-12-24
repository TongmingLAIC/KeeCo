import { expect, it } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import {
  stageWordCommands,
  wordDraftBlock
} from '../../packages/plugins/src/modules/office/client/officeWordEditing.js';
import type { DocxBlock, OfficeCommand } from '../../src/client/shared/api/types/office.js';
import {
  wordTypingChange,
  type WordTypingIntent
} from '../../packages/plugins/src/modules/office/client/officeWordTyping.js';

const engine = new DocxFormatEngine();
const source = zipFromParts({
  'word/document.xml': new TextEncoder().encode(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="00000001"><w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>😀</w:t></w:r></w:p></w:body></w:document>'
  )
});
const block = (engine.inspect(source).metadata.blocks as DocxBlock[])[0]!;
const text = (value: string): [string, OfficeCommand[], string] => [
  'block:p1',
  [{ type: 'setTextBody', blockId: 'p1', text: value }],
  value
];
const bold = (enabled: boolean): [string, OfficeCommand[]] => [
  'run:p1:2:2:bold',
  [{ type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, bold: enabled }]
];
const visible = (value: DocxBlock) =>
  value.runs?.flatMap((run) =>
    [...run.text].map((text) => ({
      text,
      bold: Boolean(run.format?.bold ?? value.textBaseFormat?.bold),
      italic: Boolean(run.format?.italic ?? value.textBaseFormat?.italic),
      underline: Boolean(run.format?.underline ?? value.textBaseFormat?.underline)
    }))
  );

it('saves hundreds of keystrokes as one text and character-style pair without restyling surrounding runs', () => {
  let intent: WordTypingIntent = {
    documentId: 'doc',
    blockId: 'p1',
    text: block.text!,
    caret: 1,
    change: { bold: false, underline: true, fontSizePt: 18, textColor: '#FF0000' }
  };
  let staged: Record<string, OfficeCommand[]> = {};
  let sequence = 0;
  for (let count = 1; count <= 200; count++) {
    const text = `A${'新'.repeat(count)}😀`;
    const next = wordTypingChange(
      intent,
      text,
      { start: count + 1, count: 0 },
      'block:p1',
      '1:false',
      Object.keys(staged).at(-1),
      () => `word-typing:p1:${++sequence}`
    );
    staged = stageWordCommands(staged, next.key!, [
      { type: 'setTextBody', blockId: 'p1', text },
      ...next.styles
    ]);
    intent = next.intent;
  }
  const commands = Object.values(staged).flat();
  expect(commands).toHaveLength(2);
  const saved = (engine.apply(source, commands).metadata.blocks as DocxBlock[])[0]!;
  expect(saved.runs).toEqual([
    { text: 'A', format: expect.objectContaining({ bold: true }) },
    {
      text: '新'.repeat(200),
      format: expect.objectContaining({
        bold: false,
        underline: true,
        fontSizePt: 18,
        textColor: '#FF0000'
      })
    },
    { text: '😀', format: expect.objectContaining({ italic: true }) }
  ]);
  expect(visible(wordDraftBlock(block, staged))).toEqual(visible(saved));
});

it.each([
  ['replace at an existing format boundary', [text('AX')]],
  [
    'insert before text after removing its original leading run',
    [
      text('😀'),
      ['run:p1:underline', [{ type: 'setRunStyle', blockId: 'p1', underline: true }]],
      text('新😀')
    ]
  ],
  [
    'replace the contents of a newly formatted range',
    [text('A😀重点'), bold(true), text('A😀新字')]
  ],
  [
    'replace an emptied paragraph after changing its format',
    [
      text(''),
      ['run:p1:underline', [{ type: 'setRunStyle', blockId: 'p1', underline: true }]],
      text('新段落')
    ]
  ],
  [
    'insert before a formatted range',
    [text('A😀重点'), bold(true), text('A😀新重点'), text('A😀新新重点')]
  ],
  ['remove before a formatted range', [text('A😀重点'), bold(true), text('A重点')]],
  ['reset to source after formatting', [text('A😀重点'), bold(true), ['block:p1', [], 'A😀']]],
  [
    'reuse a format control after typing',
    [text('A😀重点'), bold(true), text('A😀重点后'), bold(false)]
  ],
  [
    'clear selected formatting before further input',
    [
      text('A😀重点'),
      bold(true),
      [
        'clear:p1',
        [{ type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, clearFormatting: true }]
      ],
      text('A😀重点后')
    ]
  ]
] as [string, [string, OfficeCommand[], string?][]][])(
  'keeps the preview equal to saved native Word runs: %s',
  (_name, edits) => {
    let staged: Record<string, OfficeCommand[]> = {};
    for (const [key, commands, value] of edits)
      staged = stageWordCommands(staged, key, commands, value);
    const result = engine.apply(source, Object.values(staged).flat());
    const saved = (result.metadata.blocks as DocxBlock[])[0]!;
    const preview = wordDraftBlock(block, staged);
    expect(preview.text).toBe(saved.text);
    expect(visible(preview)).toEqual(visible(saved));
  }
);

it('saves a multi-paragraph style batch at exact Unicode boundaries without restyling outer text', () => {
  const bytes = zipFromParts({
    'word/document.xml': new TextEncoder().encode(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        ['保留😀重点', '完整中段', '重点保留', '范围外段落']
          .map(
            (text) =>
              `<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t>${text}</w:t></w:r></w:p>`
          )
          .join('') +
        '</w:body></w:document>'
    )
  });
  const original = engine.inspect(bytes).metadata.blocks as DocxBlock[];
  const commands = [
    { type: 'setRunStyle', blockId: original[0]!.blockId, start: 2, count: 3, bold: true },
    { type: 'setRunStyle', blockId: original[1]!.blockId, start: 0, count: 4, bold: true },
    { type: 'setRunStyle', blockId: original[2]!.blockId, start: 0, count: 2, bold: true }
  ];
  const staged = stageWordCommands({}, 'run:selection:1', commands);
  const saved = engine.apply(bytes, Object.values(staged).flat()).metadata.blocks as DocxBlock[];
  for (let index = 0; index < original.length; index++) {
    expect(visible(saved[index]!)).toEqual(visible(wordDraftBlock(original[index]!, staged)));
    expect(saved[index]!.format?.align).toBe('right');
    expect(wordDraftBlock(original[index]!, staged).format?.align).toBe('right');
  }
  expect(visible(saved[0]!)?.map((char) => char.bold)).toEqual([false, false, true, true, true]);
  expect(visible(saved[1]!)?.every((char) => char.bold)).toBe(true);
  expect(visible(saved[2]!)?.map((char) => char.bold)).toEqual([true, true, false, false]);
  expect(visible(saved[3]!)).toEqual(visible(original[3]!));
  expect(saved.every((block) => visible(block)?.every((char) => char.italic))).toBe(true);
});
