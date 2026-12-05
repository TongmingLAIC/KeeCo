import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}
function paragraphViewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  const view = inspectDocument(opened).slides[0]!.elements.find(
    (item) => item.elementId === elementId
  )!;
  return view.paragraphs[0]!;
}

test('sets paragraph before/after spacing, round-tripping through a:pPr', () => {
  const opened = openDocument(createPresentation('段距'), testHost);
  const element = titleOf(opened);
  const paragraph = element.paragraphs[0]!;
  const result = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        spaceBeforePt: 12,
        spaceAfterPt: 12
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const view = paragraphViewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.spaceBeforePt).toBe(12);
  expect(view.spaceAfterPt).toBe(12);
});

test('updating only before keeps the existing after', () => {
  const opened = openDocument(createPresentation('保留段后'), testHost);
  const element = titleOf(opened);
  const paragraph = element.paragraphs[0]!;
  const first = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        spaceBeforePt: 6,
        spaceAfterPt: 18
      }
    ],
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  const result = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        spaceBeforePt: 0
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = paragraphViewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.spaceBeforePt).toBe(0);
  expect(view.spaceAfterPt).toBe(18);
});
