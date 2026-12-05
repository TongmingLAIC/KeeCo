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

test('sets a table cell text anchor and reads it back', () => {
  for (const anchor of ['center', 'bottom', 'top'] as const) {
    const result = applyCommands(
      source,
      [{ type: 'setTableCellAnchor', elementId: table.elementId, row: 0, column: 0, anchor }],
      testHost
    );
    expect(result.certificate.f2).toBe('pass');
    const view = cellOf(openDocument(result.output, testHost));
    expect(view.cells!.find((cell) => cell.row === 0 && cell.column === 0)!.anchor).toBe(anchor);
    // Other cells keep their text.
    expect(view.cells!.find((cell) => cell.row === 0 && cell.column === 1)!.text).toBe(
      table.cells!.find((cell) => cell.row === 0 && cell.column === 1)!.text
    );
  }
});

test('rejects an invalid anchor and a cell outside the table', () => {
  expect(() =>
    applyCommands(
      source,
      [
        {
          type: 'setTableCellAnchor',
          elementId: table.elementId,
          row: 0,
          column: 0,
          anchor: 'middle' as never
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
          type: 'setTableCellAnchor',
          elementId: table.elementId,
          row: 99,
          column: 99,
          anchor: 'center'
        }
      ],
      testHost
    )
  ).toThrow();
});
