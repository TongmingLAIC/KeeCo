import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}

test('PPT paragraph line spacing survives apply, save and reopen', () => {
  const opened = openDocument(createPresentation('行间距'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;

  // The f2 certificate re-reads a:pPr after the write; lnSpc stores the
  // multiple as a:spcPct, so the postcondition must read spcPct, not spcPts.
  const spaced = applyCommands(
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
  expect(spaced.certificate.f2).toBe('pass');

  const reopened = openDocument(spaced.output, testHost);
  const view = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  expect(view.paragraphs[0]!.lineSpacing).toBe(1.5);
  expect(view.paragraphs[0]!.text).toBe(element.paragraphs[0]!.text);

  // Re-applying the same multiple stays a passing no-op, and a different
  // multiple rewrites the stored value.
  const again = applyCommands(
    reopened,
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
  expect(again.certificate.f2).toBe('pass');
  const doubled = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        lineSpacingPercent: 200
      }
    ],
    testHost
  );
  expect(doubled.certificate.f2).toBe('pass');
  const doubledView = inspectDocument(
    openDocument(doubled.output, testHost)
  ).slides[0]!.elements.find((item) => item.elementId === element.elementId)!;
  expect(doubledView.paragraphs[0]!.lineSpacing).toBe(2);
});

test('text-overflow guard counts the enlarged line spacing', () => {
  const titleOf = (opened: ReturnType<typeof openDocument>) =>
    opened.model.slides[0]!.elements.find(
      (item) => item.kind === 'shape' && item.capability === 'editableVerified'
    )!;
  // Double the title box so it admits a third line at single spacing.
  const boxDoubled = (opened: ReturnType<typeof openDocument>) => {
    const element = titleOf(opened);
    return openDocument(
      applyCommands(
        opened,
        [
          {
            type: 'setTransform',
            elementId: element.elementId,
            xEmu: element.xEmu,
            yEmu: element.yEmu,
            cxEmu: element.cxEmu,
            cyEmu: element.cyEmu * 2
          }
        ],
        testHost
      ).output,
      testHost
    );
  };
  const setText = (opened: ReturnType<typeof openDocument>, lines: string[]) => {
    const element = titleOf(opened);
    const current = inspectDocument(opened).slides[0]!.elements.find(
      (item) => item.elementId === element.elementId
    )!;
    return {
      elementId: element.elementId,
      expectedText: current.text,
      paragraphs: lines.map((text) => ({ runs: [{ text }] }))
    };
  };
  const twoLines = ['一', '二'];
  const threeLines = ['一', '二', '三'];

  // Unspaced: the doubled box admits the third line.
  const plainGrown = boxDoubled(openDocument(createPresentation('溢出基线'), testHost));
  const widened = applyCommands(
    plainGrown,
    [{ type: 'setTextBody', stylePolicy: 'preserveRuns', ...setText(plainGrown, threeLines) }],
    testHost
  );
  expect(widened.certificate.f2).toBe('pass');

  // At a 2.0x multiple the doubled box is back to its original line budget:
  // same-size edits still pass, an added line is rejected before any write.
  const spacedBase = boxDoubled(openDocument(createPresentation('溢出行距'), testHost));
  const withTwo = applyCommands(
    spacedBase,
    [{ type: 'setTextBody', stylePolicy: 'preserveRuns', ...setText(spacedBase, twoLines) }],
    testHost
  );
  const spacedDoc = openDocument(withTwo.output, testHost);
  const element = titleOf(spacedDoc);
  const spacedApply = applyCommands(
    spacedDoc,
    inspectDocument(spacedDoc)
      .slides[0]!.elements.find((item) => item.elementId === element.elementId)!
      .paragraphs.map((paragraph) => ({
        type: 'setParagraphProps' as const,
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        lineSpacingPercent: 200
      })),
    testHost
  );
  expect(spacedApply.certificate.f2).toBe('pass');
  const spacedAfter = openDocument(spacedApply.output, testHost);
  expect(() =>
    applyCommands(
      spacedAfter,
      [
        {
          type: 'setTextBody',
          stylePolicy: 'preserveRuns',
          ...setText(spacedAfter, threeLines)
        }
      ],
      testHost
    )
  ).toThrowError(/文字内容超出当前文本框/);

  // The interactive editor opts out: PowerPoint displays overflowing text,
  // so the same edit carries allowOverflow and must succeed.
  const overflowed = applyCommands(
    spacedAfter,
    [
      {
        type: 'setTextBody',
        stylePolicy: 'preserveRuns',
        ...setText(spacedAfter, threeLines),
        allowOverflow: true
      }
    ],
    testHost
  );
  expect(overflowed.certificate.f2).toBe('pass');
  const overflowView = inspectDocument(
    openDocument(overflowed.output, testHost)
  ).slides[0]!.elements.find((item) => item.elementId === element.elementId)!;
  expect(overflowView.text).toBe('一\n二\n三');
});
