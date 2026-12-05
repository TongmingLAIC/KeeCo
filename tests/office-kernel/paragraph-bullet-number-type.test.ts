import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import {
  parseXml,
  elementsByNs,
  directChildren,
  attr,
  NS
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}

test('sets a numbered bullet style and reads it back', () => {
  const opened = openDocument(createPresentation('编号样式'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const result = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'number',
        bulletNumberType: 'romanUcPeriod'
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const view = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const paragraph = view.paragraphs[0]!;
  expect(paragraph.bullet).toBe('number');
  expect(paragraph.bulletNumberType).toBe('romanUcPeriod');

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const root = parseXml(reopened.parts.get(native.partName)!);
  const pPr = elementsByNs(root, NS.drawing, 'pPr')[0]!;
  const auto = directChildren(pPr, NS.drawing, 'buAutoNum')[0]!;
  expect(attr(auto, 'type')).toBe('romanUcPeriod');
});

test('changing the number style keeps the numbered bullet', () => {
  const opened = openDocument(createPresentation('切换编号'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const first = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'number'
      }
    ],
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  expect(
    inspectDocument(reopened).slides[0]!.elements.find(
      (item) => item.elementId === element.elementId
    )!.paragraphs[0]!.bulletNumberType
  ).toBe('arabicPeriod');
  const second = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'number',
        bulletNumberType: 'alphaLcPeriod'
      }
    ],
    testHost
  );
  expect(second.certificate.f2).toBe('pass');
  const view = inspectDocument(openDocument(second.output, testHost)).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  expect(view.paragraphs[0]!.bulletNumberType).toBe('alphaLcPeriod');
});

test('rejects an unknown number style and a style without a number bullet', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const unknown = {
    type: 'setParagraphProps',
    elementId: element.elementId,
    paragraphId,
    bullet: 'number',
    bulletNumberType: 'greek'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([unknown])).toThrow();
  const noNumber = {
    type: 'setParagraphProps',
    elementId: element.elementId,
    paragraphId,
    bullet: 'char',
    bulletChar: '•',
    bulletNumberType: 'romanUcPeriod'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([noNumber])).toThrow();
});
