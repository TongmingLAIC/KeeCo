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

test('flows a text body into columns and reports the count', () => {
  const opened = openDocument(createPresentation('分栏'), testHost);
  const elementId = firstShape(opened).elementId;
  const applied = applyCommands(
    opened,
    [{ type: 'setTextColumns', elementId, count: 3, spacingEmu: 228600 }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  expect(firstShape(reopened).textColumns).toBe(3);
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).toMatch(/numCol="3"/);
  expect(xml).toMatch(/spcCol="228600"/);
});

test('restores a single column with count 1', () => {
  const opened = openDocument(createPresentation('还原分栏'), testHost);
  const elementId = firstShape(opened).elementId;
  const multi = applyCommands(opened, [{ type: 'setTextColumns', elementId, count: 2 }], testHost);
  const single = applyCommands(
    openDocument(multi.output, testHost),
    [{ type: 'setTextColumns', elementId, count: 1 }],
    testHost
  );
  expect(single.certificate.f2).toBe('pass');
  const reopened = openDocument(single.output, testHost);
  expect(firstShape(reopened).textColumns).toBeUndefined();
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).toMatch(/numCol="1"/);
});

test('rejects an out-of-range count and a non-shape target', () => {
  const opened = openDocument(createPresentation('非法分栏'), testHost);
  const elementId = firstShape(opened).elementId;
  expect(() =>
    applyCommands(opened, [{ type: 'setTextColumns', elementId, count: 0 }], testHost)
  ).toThrow(/count/);
  expect(() =>
    applyCommands(opened, [{ type: 'setTextColumns', elementId, count: 17 }], testHost)
  ).toThrow(/count/);
});
