import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

const bytes = readFileSync(
  new URL('../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx', import.meta.url)
);
const source = openDocument(bytes, testHost);
const table = inspectDocument(source)
  .slides.flatMap((slide) => slide.elements)
  .find((element) => element.kind === 'table')!;
const originalWidths = table.tableGeometry!.columnWidths;
const originalCells = table.cells!;

const viewOf = (opened: ReturnType<typeof openDocument>) =>
  inspectDocument(opened)
    .slides.flatMap((slide) => slide.elements)
    .find((element) => element.elementId === table.elementId)!;

it('inserts a column, grows the frame by the source width, and leaves the new cells empty', () => {
  const width = originalWidths[0]!;
  const result = applyCommands(
    source,
    [
      {
        type: 'insertTableColumn',
        elementId: table.elementId,
        column: 0,
        sourceColumn: 0
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const after = viewOf(openDocument(result.output, testHost));
  expect(after.cxEmu).toBe(table.cxEmu + width);
  expect(after.tableGeometry!.columnWidths.length).toBe(originalWidths.length + 1);
  expect(after.tableGeometry!.columnWidths[1]).toBe(width);
  // The cloned column's cells are present but carry no text.
  const newColumn = after.cells!.filter((cell) => cell.column === 1);
  expect(newColumn.length).toBe(originalCells.filter((cell) => cell.column === 0).length);
  expect(newColumn.every((cell) => cell.text === '')).toBe(true);
});

it('deletes a column, shrinks the frame by its width, and renumbers the trailing cells', () => {
  const width = originalWidths[0]!;
  const result = applyCommands(
    source,
    [{ type: 'deleteTableColumn', elementId: table.elementId, column: 0 }],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');
  const after = viewOf(openDocument(result.output, testHost));
  expect(after.cxEmu).toBe(table.cxEmu - width);
  expect(after.tableGeometry!.columnWidths).toEqual(originalWidths.slice(1));
  // The former second column is now first.
  const firstColumnText = after.cells!.filter((cell) => cell.column === 0).map((cell) => cell.text);
  const formerSecond = originalCells.filter((cell) => cell.column === 1).map((cell) => cell.text);
  expect(firstColumnText).toEqual(formerSecond);
});

it('rejects a column outside the table and refuses to remove the last column', () => {
  expect(() =>
    applyCommands(
      source,
      [{ type: 'deleteTableColumn', elementId: table.elementId, column: 99 }],
      testHost
    )
  ).toThrow('outside');
  // Collapse to a single column, then refuse the final delete.
  let opened = source;
  while (viewOf(opened).tableGeometry!.columnWidths.length > 1) {
    opened = openDocument(
      applyCommands(
        opened,
        [{ type: 'deleteTableColumn', elementId: table.elementId, column: 0 }],
        testHost
      ).output,
      testHost
    );
  }
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'deleteTableColumn', elementId: table.elementId, column: 0 }],
      testHost
    )
  ).toThrow(/retain one column/);
});
