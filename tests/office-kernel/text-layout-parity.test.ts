import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  openDocument,
  applyCommands,
  inspectDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList, type DisplayItem } from '../../packages/office-kernel/src/render-tree.js';
import { layoutText, type DisplayParagraph } from '../../packages/office-kernel/src/text.js';
import { draftParagraphs } from '../../packages/plugins/src/modules/office/client/officePptTextLayout.js';
import { pptTextCommands } from '../../packages/plugins/src/modules/office/client/officeTextEdit.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import type { OfficeElement } from '../../src/client/shared/api/types/office.js';
import { testHost } from './host.js';

const positioned = (item: DisplayItem, paragraphs: DisplayParagraph[]) => {
  const body = item.body!;
  return layoutText(
    paragraphs,
    item.x + body.insetL,
    item.y + body.insetT,
    Math.max(4, item.width - body.insetL - body.insetR),
    Math.max(4, item.height - body.insetT - body.insetB),
    body.anchor,
    body.autofitScale
  ).lines;
};
test.each(['ABXD', 'AB!CD', 'AB😀CD', 'AD', '', '第一段\n\n最后一段\n'])(
  'matches optimistic text layout to actual native save/reopen for %s',
  (text) => {
    const initial = openDocument(createPresentation('ABCD'), testHost);
    const id = initial.model.slides[0]!.elements[0]!.elementId;
    const styled = applyCommands(
      initial,
      [
        {
          type: 'setTransform',
          elementId: id,
          xEmu: 100000,
          yEmu: 100000,
          cxEmu: 8000000,
          cyEmu: 4000000
        },
        {
          type: 'setParagraphProps',
          elementId: id,
          align: 'center'
        },
        {
          type: 'setTextRangeStyle',
          elementId: id,
          range: { startScalar: 2, endScalar: 4 },
          expectedText: 'CD',
          fontSizePt: 36,
          bold: true,
          underline: true,
          baseline: 30000
        }
      ],
      testHost
    );
    const source = openDocument(styled.output, testHost);
    const view = inspectDocument(source).slides[0]!.elements.find(
      (element) => element.elementId === id
    )! as OfficeElement;
    const before = displayList(
      source.model,
      source.model.slides[0]!.slideId,
      source.parts
    ).items.find((item) => item.elementId === id)!;
    const planned = positioned(before, draftParagraphs(before.paragraphs!, text));
    const saved = applyCommands(source, pptTextCommands(view, text) as DocumentCommand[], testHost);
    const reopened = openDocument(saved.output, testHost);
    const after = displayList(
      reopened.model,
      reopened.model.slides[0]!.slideId,
      reopened.parts
    ).items.find((item) => item.elementId === id)!;
    expect(positioned(after, after.paragraphs!)).toEqual(planned);
    expect(
      reopened.model.slides[0]!.elements.find((element) => element.elementId === id)!.text
    ).toBe(text);
  }
);

test('retains leading spaces and explicit empty visual lines with scalar insertion offsets', () => {
  const lines = layoutText(
    [{ align: 'left', level: 0, runs: [{ text: '  A\n\nB\n', fontSizePt: 18 }] }],
    0,
    0,
    400,
    400,
    't',
    1
  ).lines;
  expect(lines).toHaveLength(4);
  expect(lines.map((line) => line.spans.map((span) => span.text).join(''))).toEqual([
    '  A',
    '',
    'B',
    ''
  ]);
  expect(lines.map((line) => line.startScalar)).toEqual([0, 4, 5, 7]);
});

test('renders native soft breaks more tightly than paragraph breaks', () => {
  const soft = layoutText(
    [
      {
        align: 'left',
        level: 0,
        softBreakOffsets: [3],
        runs: [{ text: '第一行\n第二行', fontSizePt: 18 }]
      }
    ],
    0,
    0,
    400,
    400,
    't',
    1
  ).lines;
  const paragraphs = layoutText(
    [
      { align: 'left', level: 0, runs: [{ text: '第一行', fontSizePt: 18 }] },
      { align: 'left', level: 0, runs: [{ text: '第二行', fontSizePt: 18 }] }
    ],
    0,
    0,
    400,
    400,
    't',
    1
  ).lines;
  const softGap = soft[1]!.baselineY - soft[0]!.baselineY;
  const paragraphGap = paragraphs[1]!.baselineY - paragraphs[0]!.baselineY;
  expect(softGap).toBeLessThan(paragraphGap);
  expect(softGap / paragraphGap).toBeCloseTo(0.75);
});
