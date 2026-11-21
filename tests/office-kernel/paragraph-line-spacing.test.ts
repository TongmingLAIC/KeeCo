import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/builtin/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/builtin/office/kernel/src/document.js';
import { testHost } from './host.js';

function bodyParagraph(opened: ReturnType<typeof openDocument>) {
  const element = opened.model.slides[0]!.elements.filter(
    (item) => item.kind === 'shape' && item.capability === 'editableVerified'
  ).reduce((tallest, item) => (item.cyEmu > tallest.cyEmu ? item : tallest));
  return { element, paragraphId: element.paragraphs[0]!.paragraphId };
}

test('line spacing applies, saves and reopens as a percentage', () => {
  const opened = openDocument(createPresentation('行间距'), testHost);
  const { element, paragraphId } = bodyParagraph(opened);
  // Line spacing is written as spcPct while spcBef/spcAft use spcPts. Reading
  // every lnSpc child as spcPts made this command fail F2 unconditionally.
  const applied = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        lineSpacingPercent: 150
      }
    ],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');

  const reopened = openDocument(applied.output, testHost);
  const view = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  // inspect reports lineSpacing as a multiple of the paragraph's own font size,
  // so a 150% line is 1.5× the size. Assert the ratio, not a raw point value.
  expect(view.paragraphs[0]!.lineSpacing).toBeCloseTo(1.5, 2);
  expect(view.paragraphs[0]!.text).toBe(element.paragraphs[0]!.text);
});

test('line spacing and fixed paragraph spacing stay independent', () => {
  const opened = openDocument(createPresentation('间距独立'), testHost);
  const { element, paragraphId } = bodyParagraph(opened);
  const applied = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        lineSpacingPercent: 200,
        spaceBeforePt: 12,
        spaceAfterPt: 6
      }
    ],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  const paragraph = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!.paragraphs[0]!;
  expect(paragraph.lineSpacing).toBeCloseTo(2, 2);
  expect(paragraph.spaceBeforePt).toBe(12);
  expect(paragraph.spaceAfterPt).toBe(6);
});
