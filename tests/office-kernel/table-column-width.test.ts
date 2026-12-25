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
const source = openDocument(bytes, testHost);
const table = inspectDocument(source)
  .slides.flatMap((slide) => slide.elements)
  .find((element) => element.kind === 'table')!;
const original = table.tableGeometry!.columnWidths;

it('resizes a table column through the whole grid and reads the new width back', () => {
  const widthEmu = original[0]! + 200_000;
  const result = applyCommands(
    source,
    [{ type: 'setTableColumnWidth', elementId: table.elementId, column: 0, widthEmu }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const after = inspectDocument(openDocument(result.output, testHost))
    .slides.flatMap((slide) => slide.elements)
    .find((element) => element.elementId === table.elementId)!;
  expect(after.tableGeometry!.columnWidths[0]).toBe(widthEmu);
  // Other columns keep their stored width.
  expect(after.tableGeometry!.columnWidths.slice(1)).toEqual(original.slice(1));
  // Cell text is untouched.
  expect(after.cells).toEqual(table.cells);
});

it('rejects a column outside the table and a non-positive width', () => {
  expect(() =>
    applyCommands(
      source,
      [
        {
          type: 'setTableColumnWidth',
          elementId: table.elementId,
          column: 99,
          widthEmu: 100_000
        }
      ],
      testHost
    )
  ).toThrow('outside');
  expect(() =>
    applyCommands(
      source,
      [{ type: 'setTableColumnWidth', elementId: table.elementId, column: 0, widthEmu: 0 }],
      testHost
    )
  ).toThrow();
});
