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
function frame(element: ReturnType<typeof titleOf>) {
  return { xEmu: element.xEmu, yEmu: element.yEmu, cxEmu: element.cxEmu, cyEmu: element.cyEmu };
}

test('rotates a shape and round-trips the angle through xfrm@rot', () => {
  const opened = openDocument(createPresentation('旋转'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [{ type: 'setTransform', elementId: element.elementId, ...frame(element), rotationDeg: 90 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  expect(viewOf(reopened, element.elementId).rotationDeg).toBe(90);

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const xfrm = elementsByNs(
    parseXml(reopened.parts.get(native.partName)!),
    NS.drawing,
    'xfrm'
  ).find((node) => attr(node, 'rot') !== undefined)!;
  expect(Number(attr(xfrm, 'rot'))).toBe(90 * 60000);
});

test('flipH and flipV write xfrm flags and round-trip', () => {
  const opened = openDocument(createPresentation('翻转'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setTransform',
        elementId: element.elementId,
        ...frame(element),
        flipH: true,
        flipV: true
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.flipH).toBe(true);
  expect(view.flipV).toBe(true);
});

test('clearing rotation and flips returns to the unrotated state', () => {
  const opened = openDocument(createPresentation('复位'), testHost);
  const element = titleOf(opened);
  const rotated = applyCommands(
    opened,
    [
      {
        type: 'setTransform',
        elementId: element.elementId,
        ...frame(element),
        rotationDeg: 180,
        flipH: true
      }
    ],
    testHost
  );
  const reopened = openDocument(rotated.output, testHost);
  const result = applyCommands(
    reopened,
    [
      {
        type: 'setTransform',
        elementId: element.elementId,
        ...frame(element),
        rotationDeg: 0,
        flipH: false
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.rotationDeg).toBeUndefined();
  expect(view.flipH).toBeUndefined();
});

test('rejects an out-of-range rotation and a non-boolean flip', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const wide = {
    type: 'setTransform',
    elementId: element.elementId,
    ...frame(element),
    rotationDeg: 400
  } as unknown as DocumentCommand;
  expect(() => validateCommands([wide])).toThrow();
  const badFlip = {
    type: 'setTransform',
    elementId: element.elementId,
    ...frame(element),
    flipH: 'yes'
  } as unknown as DocumentCommand;
  expect(() => validateCommands([badFlip])).toThrow();
});
