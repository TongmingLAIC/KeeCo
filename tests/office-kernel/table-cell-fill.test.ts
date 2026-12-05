import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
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
const cellOf = (opened: ReturnType<typeof openDocument>) =>
  inspectDocument(opened)
    .slides.flatMap((slide) => slide.elements)
    .find((element) => element.elementId === table.elementId)!;

test('fills one table cell and clears it back to the table style', () => {
  const filled = applyCommands(
    source,
    [
      {
        type: 'setTableCellFill',
        elementId: table.elementId,
        row: 0,
        column: 0,
        fillColor: '#FFCC00'
      }
    ],
    testHost
  );
  expect(filled.certificate.f2).toBe('pass');
  const filledView = cellOf(openDocument(filled.output, testHost));
  expect(filledView.cells!.find((cell) => cell.row === 0 && cell.column === 0)!.fillColor).toBe(
    '#FFCC00'
  );
  // Other cells and the text are untouched.
  expect(filledView.cells!.find((cell) => cell.row === 0 && cell.column === 1)!.fillColor).toBe(
    table.cells!.find((cell) => cell.row === 0 && cell.column === 1)!.fillColor
  );

  const cleared = applyCommands(
    openDocument(filled.output, testHost),
    [
      { type: 'setTableCellFill', elementId: table.elementId, row: 0, column: 0, fillColor: 'none' }
    ],
    testHost
  );
  expect(cleared.certificate.f2).toBe('pass');
  expect(
    cellOf(openDocument(cleared.output, testHost)).cells!.find(
      (cell) => cell.row === 0 && cell.column === 0
    )!.fillColor
  ).toBeUndefined();
});

test('rewrites an existing cell fill without stacking a second solidFill', () => {
  const first = applyCommands(
    source,
    [
      {
        type: 'setTableCellFill',
        elementId: table.elementId,
        row: 0,
        column: 0,
        fillColor: '#112233'
      }
    ],
    testHost
  );
  const second = applyCommands(
    openDocument(first.output, testHost),
    [
      {
        type: 'setTableCellFill',
        elementId: table.elementId,
        row: 0,
        column: 0,
        fillColor: '#445566'
      }
    ],
    testHost
  );
  expect(second.certificate.f2).toBe('pass');
  expect(
    cellOf(openDocument(second.output, testHost)).cells!.find(
      (cell) => cell.row === 0 && cell.column === 0
    )!.fillColor
  ).toBe('#445566');
});

test('rejects an invalid colour and a cell outside the table', () => {
  expect(() =>
    applyCommands(
      source,
      [
        {
          type: 'setTableCellFill',
          elementId: table.elementId,
          row: 0,
          column: 0,
          fillColor: 'red'
        }
      ],
      testHost
    )
  ).toThrow();
  expect(() =>
    applyCommands(
      source,
      [
        {
          type: 'setTableCellFill',
          elementId: table.elementId,
          row: 99,
          column: 99,
          fillColor: '#123456'
        }
      ],
      testHost
    )
  ).toThrow();
});
