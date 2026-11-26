import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import type { DocumentCommand } from '../../packages/plugins/src/modules/office/kernel/src/protocol.js';
import { testHost } from './host.js';

const bytes = readFileSync(
  new URL('../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx', import.meta.url)
);
const source = openDocument(bytes, testHost);
const view = inspectDocument(source);
const table = view.slides[5]!.elements.find((e) => e.kind === 'table')!;
const body = view.slides[3]!.elements.find((e) => e.name === 'Body 事项一')!;

it('copies the native element beside its source, preserving styles and allocating a usable alias', () => {
  const batch = applyCommands(
    source,
    [
      {
        type: 'duplicateElement',
        elementId: body.elementId,
        clientRef: 'new',
        name: 'Copy',
        xEmu: 25,
        yEmu: 75,
        cxEmu: body.cxEmu,
        cyEmu: body.cyEmu
      },
      {
        type: 'setTextBody',
        elementId: 'new',
        stylePolicy: 'inheritFirstRun',
        paragraphs: [{ runs: [{ text: '原生样式', fontSizeHundredths: 1325 }] }]
      }
    ],
    testHost
  );
  const after = inspectDocument(openDocument(batch.output, testHost));
  const shapes = after.slides[3]!.elements;
  const i = shapes.findIndex((e) => e.elementId === body.elementId);
  const copy = shapes[i + 1]!;
  expect(copy).toMatchObject({
    elementId: batch.allocatedIds.new,
    name: 'Copy',
    xEmu: 25,
    yEmu: 75,
    text: '原生样式',
    fontSizePt: 13.25,
    bold: true,
    textColor: body.textColor
  });
  expect(shapes[i]).toEqual(body);
  expect(after.styleParts).toEqual(view.styleParts);
  expect(batch.certificate.f2).toBe('pass');
});

it('inserts an empty styled row and removes it, preserving the underlying table cells and frame', () => {
  const insert = applyCommands(
    source,
    [{ type: 'insertTableRow', elementId: table.elementId, row: 1 }],
    testHost
  );
  const added = openDocument(insert.output, testHost);
  const expanded = inspectDocument(added).slides[5]!.elements.find(
    (e) => e.elementId === table.elementId
  )!;
  expect(expanded.rowCount).toBe(table.rowCount! + 1);
  expect(expanded.cyEmu).toBe(table.cyEmu + table.tableGeometry!.rowHeights[1]!);
  expect(expanded.cells?.filter((c) => c.row === 2).map((c) => [c.text, c.fontSizePt])).toEqual(
    table.cells?.filter((c) => c.row === 1).map((c) => ['', c.fontSizePt])
  );
  const removed = applyCommands(
    added,
    [{ type: 'deleteTableRow', elementId: table.elementId, row: 2 }],
    testHost
  );
  expect(
    Buffer.from(openDocument(removed.output, testHost).parts.get(view.slides[5]!.partName)!)
  ).toEqual(Buffer.from(source.parts.get(view.slides[5]!.partName)!));
  const deleteToEmpty = Array.from({ length: table.rowCount! }, (): DocumentCommand => ({
    type: 'deleteTableRow',
    elementId: table.elementId,
    row: 0
  }));
  expect(() => applyCommands(source, deleteToEmpty, testHost)).toThrow('retain one row');
  expect(() =>
    applyCommands(
      source,
      [{ type: 'insertTableRow', elementId: table.elementId, row: 99 }],
      testHost
    )
  ).toThrow('outside');
  expect(() =>
    applyCommands(
      source,
      [{ type: 'duplicateElement', elementId: body.elementId, clientRef: 'half', xEmu: 100 }],
      testHost
    )
  ).toThrow('complete positive-size frame');
});
