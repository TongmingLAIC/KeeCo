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

test('sets a bullet colour and reads it back through inspect', () => {
  const opened = openDocument(createPresentation('符号颜色'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const result = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'char',
        bulletChar: '•',
        bulletColor: '#FF0000'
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
  expect(paragraph.bullet).toBe('char');
  expect(paragraph.bulletChar).toBe('•');
  expect(paragraph.bulletColor).toBe('#FF0000');

  // The native pPr carries a buClr/srgbClr in the expected case.
  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const root = parseXml(reopened.parts.get(native.partName)!);
  const pPr = elementsByNs(root, NS.drawing, 'pPr')[0]!;
  const buClr = directChildren(pPr, NS.drawing, 'buClr')[0]!;
  const srgb = directChildren(buClr, NS.drawing, 'srgbClr')[0]!;
  expect(attr(srgb, 'val')).toBe('FF0000');
});

test('a bullet-colour-only change keeps the existing bullet and spacing', () => {
  const opened = openDocument(createPresentation('保留项目符号'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const withBullet = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'char',
        bulletChar: '•',
        lineSpacingPercent: 150
      }
    ],
    testHost
  );
  expect(withBullet.certificate.f2).toBe('pass');
  const reopened = openDocument(withBullet.output, testHost);
  const recolored = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bulletColor: '#00FF00'
      }
    ],
    testHost
  );
  expect(recolored.certificate.f2).toBe('pass');
  const view = inspectDocument(openDocument(recolored.output, testHost)).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const paragraph = view.paragraphs[0]!;
  // The bullet and its line spacing survive the colour-only change.
  expect(paragraph.bullet).toBe('char');
  expect(paragraph.bulletChar).toBe('•');
  expect(paragraph.bulletColor).toBe('#00FF00');
  expect(paragraph.lineSpacing).toBe(1.5);
});

test('empty bulletColor clears the explicit colour', () => {
  const opened = openDocument(createPresentation('清除颜色'), testHost);
  const element = titleOf(opened);
  const paragraphId = element.paragraphs[0]!.paragraphId;
  const colored = applyCommands(
    opened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        bullet: 'char',
        bulletChar: '•',
        bulletColor: '#123456'
      }
    ],
    testHost
  );
  const reopened = openDocument(colored.output, testHost);
  const cleared = applyCommands(
    reopened,
    [{ type: 'setParagraphProps', elementId: element.elementId, paragraphId, bulletColor: '' }],
    testHost
  );
  expect(cleared.certificate.f2).toBe('pass');
  const view = inspectDocument(openDocument(cleared.output, testHost)).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  expect(view.paragraphs[0]!.bulletColor).toBeUndefined();
  expect(view.paragraphs[0]!.bullet).toBe('char');
});

test('rejects an invalid bullet colour', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setParagraphProps',
    elementId: element.elementId,
    paragraphId: element.paragraphs[0]!.paragraphId,
    bulletColor: 'red'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
