import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

function firstShape(opened: ReturnType<typeof openDocument>) {
  return inspectDocument(opened).slides[0]!.elements.find((element) => element.kind === 'shape')!;
}

test('sets a vertical text direction and reports it', () => {
  const opened = openDocument(createPresentation('竖排'), testHost);
  const elementId = firstShape(opened).elementId;
  const applied = applyCommands(
    opened,
    [{ type: 'setTextDirection', elementId, direction: 'eaVert' }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  expect(firstShape(reopened).textDirection).toBe('eaVert');
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).toMatch(/vert="eaVert"/);
});

test('restores horizontal flow with horz and removes the attribute', () => {
  const opened = openDocument(createPresentation('还原竖排'), testHost);
  const elementId = firstShape(opened).elementId;
  const vertical = applyCommands(
    opened,
    [{ type: 'setTextDirection', elementId, direction: 'vert' }],
    testHost
  );
  const horizontal = applyCommands(
    openDocument(vertical.output, testHost),
    [{ type: 'setTextDirection', elementId, direction: 'horz' }],
    testHost
  );
  expect(horizontal.certificate.f2).toBe('pass');
  const reopened = openDocument(horizontal.output, testHost);
  expect(firstShape(reopened).textDirection).toBeUndefined();
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).not.toMatch(/vert="vert"/);
});

test('inserts a vertical text box with the requested direction', () => {
  const opened = openDocument(createPresentation('插入竖排'), testHost);
  const slideId = opened.model.slides[0]!.slideId;
  const applied = applyCommands(
    opened,
    [
      {
        type: 'insertTextBox',
        slideId,
        clientRef: 'vtb',
        text: '竖排文字',
        xEmu: 100,
        yEmu: 100,
        cxEmu: 500000,
        cyEmu: 2000000,
        direction: 'eaVert'
      }
    ],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  const box = inspectDocument(reopened).slides[0]!.elements.find((element) =>
    element.name.startsWith('Text')
  )!;
  expect(box.textDirection).toBe('eaVert');
});

test('rejects an unknown direction and a non-shape target', () => {
  const opened = openDocument(createPresentation('非法竖排'), testHost);
  const elementId = firstShape(opened).elementId;
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'setTextDirection', elementId, direction: 'diagonal' as 'horz' }],
      testHost
    )
  ).toThrow(/direction/);
});
