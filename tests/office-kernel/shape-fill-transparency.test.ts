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

test('sets a shape fill colour and transparency, writing srgbClr/alpha', () => {
  const opened = openDocument(createPresentation('透明度'), testHost);
  const element = titleOf(opened);
  const result = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        fillColor: '#3366CC',
        fillTransparency: 40
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const view = viewOf(reopened, element.elementId);
  expect(view.fillColor).toBe('#3366CC');
  expect(view.fillTransparency).toBe(40);

  const native = reopened.model.slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  const srgb = elementsByNs(
    parseXml(reopened.parts.get(native.partName)!),
    NS.drawing,
    'srgbClr'
  )[0]!;
  const alpha = elementsByNs(srgb, NS.drawing, 'alpha')[0]!;
  expect(Number(attr(alpha, 'val'))).toBe(60000);
});

test('a transparency-only change keeps the existing fill colour', () => {
  const opened = openDocument(createPresentation('保持颜色'), testHost);
  const element = titleOf(opened);
  const withFill = applyCommands(
    opened,
    [{ type: 'setElementStyle', elementId: element.elementId, fillColor: '#00AA55' }],
    testHost
  );
  const reopened = openDocument(withFill.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, fillTransparency: 75 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.fillColor).toBe('#00AA55');
  expect(view.fillTransparency).toBe(75);
});

test('transparency 0 clears the alpha so the fill is fully opaque again', () => {
  const opened = openDocument(createPresentation('不透明'), testHost);
  const element = titleOf(opened);
  const faded = applyCommands(
    opened,
    [
      {
        type: 'setElementStyle',
        elementId: element.elementId,
        fillColor: '#884400',
        fillTransparency: 50
      }
    ],
    testHost
  );
  const reopened = openDocument(faded.output, testHost);
  const result = applyCommands(
    reopened,
    [{ type: 'setElementStyle', elementId: element.elementId, fillTransparency: 0 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const view = viewOf(openDocument(result.output, testHost), element.elementId);
  expect(view.fillColor).toBe('#884400');
  expect(view.fillTransparency).toBeUndefined();
});

test('rejects an out-of-range transparency', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const element = titleOf(opened);
  const bad = {
    type: 'setElementStyle',
    elementId: element.elementId,
    fillTransparency: 140
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});
