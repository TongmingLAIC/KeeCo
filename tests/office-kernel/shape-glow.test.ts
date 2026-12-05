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

test('adds a glow effect and round-trips the flag', () => {
  const opened = openDocument(createPresentation('发光'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, glow: true }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).glow).toBe(true);

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const glow = elementsByNs(parseXml(reopened.parts.get(native.partName)!), NS.drawing, 'glow')[0]!;
  expect(glow).toBeTruthy();
});

test('toggling glow off removes the effect', () => {
  const opened = openDocument(createPresentation('关闭发光'), testHost);
  const element = titleOf(opened);
  const on = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, glow: true }],
    testHost
  );
  const reopened = openDocument(on.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, glow: false }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  expect(viewOf(openDocument(result.output, testHost), element.elementId).glow).toBeUndefined();
});

test('glow on is idempotent and keeps other style', () => {
  const opened = openDocument(createPresentation('幂等'), testHost);
  const element = titleOf(opened);
  const first = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        fillColor: '#AABBCC',
        glow: true
      }
    ],
    testHost
  );
  const reopened = openDocument(first.output, testHost);
  const again = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, glow: true }],
    testHost
  );
  expect(again.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(again.output, testHost), element.elementId);
  expect(view.fillColor).toBe('#AABBCC');
  expect(view.glow).toBe(true);
});

test('rejects a non-boolean glow flag', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    glow: 'on'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
