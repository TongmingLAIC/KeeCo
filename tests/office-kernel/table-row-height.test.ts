import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { testHost } from './host.js';

const bytes = readFileSync(
  new URL('../../packages/office-kernel/templates/weekly.pptx', import.meta.url)
);
const view = inspectDocument(openDocument(bytes, testHost));
const slide = view.slides.find((item) => item.elements.some((e) => e.kind === 'table'))!;
const table = slide.elements.find((element) => element.kind === 'table')!;
const source = openDocument(bytes, testHost);

it('resizes a table row, grows the frame by the delta, and reads the new height back', () => {
  const heightEmu = table.tableGeometry!.rowHeights[0]! + 200_000;
  const result = applyCommands(
    source,
    [{ type: 'setTableRowHeight', elementId: table.elementId, row: 0, heightEmu }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const after = inspectDocument(openDocument(result.output, testHost))
    .slides.flatMap((item) => item.elements)
    .find((element) => element.elementId === table.elementId)!;
  expect(after.tableGeometry!.rowHeights[0]).toBe(heightEmu);
  expect(after.tableGeometry!.rowHeights.slice(1)).toEqual(
    table.tableGeometry!.rowHeights.slice(1)
  );
  expect(after.cyEmu).toBe(table.cyEmu + 200_000);
  expect(after.cells).toEqual(table.cells);
});

it('rejects a row outside the table and a non-positive height', () => {
  expect(() =>
    applyCommands(
      source,
      [{ type: 'setTableRowHeight', elementId: table.elementId, row: 99, heightEmu: 100_000 }],
      testHost
    )
  ).toThrow('outside');
  expect(() =>
    applyCommands(
      source,
      [{ type: 'setTableRowHeight', elementId: table.elementId, row: 0, heightEmu: 0 }],
      testHost
    )
  ).toThrow();
});
