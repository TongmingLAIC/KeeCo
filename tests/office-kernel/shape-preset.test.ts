import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { nativeElement } from '../../packages/plugins/src/modules/office/kernel/src/package-ops.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import {
  elementsByNs,
  attr,
  NS
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { capture, testHost } from './host.js';

/** Insert an editable text box and return the reopened deck plus its elementId. */
function deckWithShape() {
  const opened = openDocument(createPresentation('形状'), testHost);
  const inserted = applyCommands(
    opened,
    [
      {
        type: 'insertTextBox',
        slideId: opened.model.slides[0]!.slideId,
        clientRef: 'box',
        text: '文字',
        xEmu: 100000,
        yEmu: 100000,
        cxEmu: 2000000,
        cyEmu: 1000000
      }
    ],
    testHost
  );
  const reopened = openDocument(inserted.output, testHost);
  const elementId = reopened.model.slides[0]!.elements.at(-1)!.elementId;
  return { reopened, elementId };
}

function presetOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  const native = opened.model.slides[0]!.elements.find((item) => item.elementId === elementId)!;
  const shape = nativeElement(opened.parts, native);
  const geom = elementsByNs(shape, NS.drawing, 'prstGeom')[0];
  return geom && attr(geom, 'prst');
}
function viewOf(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('accepts a drawable preset and rejects an unknown one', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const title = opened.model.slides[0]!.elements[0]!;
  expect(
    capture(() =>
      validateCommands([{ type: 'setShapePreset', elementId: title.elementId, preset: 'nope' }])
    )
  ).toMatchObject({ code: 'operationInvalid' });
  expect(() =>
    validateCommands([{ type: 'setShapePreset', elementId: title.elementId, preset: 'ellipse' }])
  ).not.toThrow();
});

test('swaps the preset while keeping the frame and text', () => {
  const { reopened, elementId } = deckWithShape();
  const before = viewOf(reopened, elementId);
  const result = applyCommands(
    reopened,
    [{ type: 'setShapePreset', elementId, preset: 'ellipse' }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const saved = openDocument(result.output, testHost);
  expect(presetOf(saved, elementId)).toBe('ellipse');
  const after = viewOf(saved, elementId);
  expect(after.shapePreset).toBe('ellipse');
  expect([after.xEmu, after.yEmu, after.cxEmu, after.cyEmu]).toEqual([
    before.xEmu,
    before.yEmu,
    before.cxEmu,
    before.cyEmu
  ]);
  expect(after.text).toBe('文字');
});

test('renders the new preset as a geometry path', () => {
  const { reopened, elementId } = deckWithShape();
  const result = applyCommands(
    reopened,
    [{ type: 'setShapePreset', elementId, preset: 'ellipse' }],
    testHost
  );
  const saved = openDocument(result.output, testHost);
  const display = displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts);
  const item = display.items.find((entry) => entry.elementId === elementId)!;
  expect(item.shapePath).toBeTruthy();
});

test('rejects a preset the editor cannot draw', () => {
  const { elementId } = deckWithShape();
  for (const preset of ['notAGeometry', 'path', 'text']) {
    const bad = { type: 'setShapePreset', elementId, preset } as unknown as DocumentCommand;
    expect(capture(() => validateCommands([bad]))).toMatchObject({ code: 'operationInvalid' });
  }
});
