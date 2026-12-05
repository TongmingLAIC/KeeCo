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

test('adds an outer shadow and round-trips through spPr/effectLst', () => {
  const opened = openDocument(createPresentation('阴影'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, shadow: true }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).shadow).toBe(true);

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const effects = elementsByNs(
    parseXml(reopened.parts.get(native.partName)!),
    NS.drawing,
    'effectLst'
  )[0]!;
  expect(directChildren(effects, NS.drawing, 'outerShdw').length).toBe(1);
});

test('shadow:false removes the outer shadow but keeps other effects', () => {
  const opened = openDocument(createPresentation('去阴影'), testHost);
  const element = titleOf(opened);
  const withShadow = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, shadow: true }],
    testHost
  );
  const reopened = openDocument(withShadow.output, testHost);
  expect(viewOf(reopened, element.elementId).shadow).toBe(true);
  const removed = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, shadow: false }],
    testHost
  );
  expect(removed.certificate.f2).toBe('pass');
  expect(viewOf(openDocument(removed.output, testHost), element.elementId).shadow).toBeUndefined();
});

test('toggling shadow is idempotent and does not duplicate the node', () => {
  const opened = openDocument(createPresentation('幂等'), testHost);
  const element = titleOf(opened);
  const once = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, shadow: true }],
    testHost
  );
  const again = applyCommands(
    openDocument(once.output, testHost),
    [{ type: 'setElementStyle', elementId: element.elementId, shadow: true }],
    testHost
  );
  expect(again.certificate.f2).toBe('pass');
  const final = openDocument(again.output, testHost);
  const native = final.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const effects = elementsByNs(
    parseXml(final.parts.get(native.partName)!),
    NS.drawing,
    'effectLst'
  )[0]!;
  expect(directChildren(effects, NS.drawing, 'outerShdw').length).toBe(1);
});

test('rejects a non-boolean shadow', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    shadow: 'yes'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
