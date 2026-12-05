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
  attr,
  NS
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { testHost } from './host.js';

function titleOf(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('adds a triangular end arrowhead to an outlined shape', () => {
  const opened = openDocument(createPresentation('箭头'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#000000',
        lineEndArrow: true
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const view = viewOf(reopened, element.elementId);
  expect(view.lineEndArrow).toBe(true);
  expect(view.lineStartArrow).toBeUndefined();

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const tail = elementsByNs(
    parseXml(reopened.parts.get(native.partName)!),
    NS.drawing,
    'tailEnd'
  )[0]!;
  expect(attr(tail, 'type')).toBe('triangle');
});

test('a start-arrow toggle keeps the end arrow and outline colour', () => {
  const opened = openDocument(createPresentation('两端'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#112233',
        lineEndArrow: true
      }
    ],
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, lineStartArrow: true }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.lineColor).toBe('#112233');
  expect(view.lineStartArrow).toBe(true);
  expect(view.lineEndArrow).toBe(true);
});

test('lineEndArrow false removes the arrowhead', () => {
  const opened = openDocument(createPresentation('移除箭头'), testHost);
  const element = titleOf(opened);
  const withArrow = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        lineColor: '#000000',
        lineEndArrow: true
      }
    ],
    testHost
  );
  const reopened = openDocument(withArrow.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, lineEndArrow: false }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  expect(viewOf(openDocument(result.output, testHost), element.elementId).lineEndArrow).toBeFalsy();
});

test('rejects a non-boolean arrow flag', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    lineEndArrow: 'yes'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
