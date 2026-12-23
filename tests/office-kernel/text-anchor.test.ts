import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import { parseXml, elementsByNs, attr, NS } from '../../packages/office-kernel/src/xml.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}

test('PPT text anchor writes a:bodyPr@anchor and reads back, leaving text untouched', () => {
  const opened = openDocument(createPresentation('垂直对齐'), testHost);
  const element = titleOf(opened);
  const before = element.text;

  for (const [textAnchor, anchor] of [
    ['top', 't'],
    ['center', 'ctr'],
    ['bottom', 'b']
  ] as const) {
    const result = applyCommands(
      opened,
      [{ type: 'setElementStyle', elementId: element.elementId, textAnchor }],
      testHost
    );
    expect(result.certificate.f2).toBe('pass');

    const reopened = openDocument(result.output, testHost);
    const view = inspectDocument(reopened).slides[0]!.elements.find(
      (item) => item.elementId === element.elementId
    )!;
    expect(view.textAnchor).toBe(textAnchor);
    expect(view.text).toBe(before);

    const native = reopened.model.slides[0]!.elements.find(
      (item) => item.elementId === element.elementId
    )!;
    const bodyPr = elementsByNs(
      parseXml(reopened.parts.get(native.partName)!),
      NS.drawing,
      'bodyPr'
    )[0]!;
    expect(attr(bodyPr, 'anchor')).toBe(anchor);
  }
});

test('PPT text anchor rejects an unknown value before it reaches the writer', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const command = {
    type: 'setElementStyle',
    elementId: element.elementId,
    textAnchor: 'middle'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([command])).toThrow();
});

test('PPT text anchor combines with run styling in one command', () => {
  const opened = openDocument(createPresentation('组合'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        textAnchor: 'center',
        bold: true
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const reopened = openDocument(result.output, testHost);
  const view = inspectDocument(reopened).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  expect(view.textAnchor).toBe('center');
  expect(view.bold).toBe(true);
});
