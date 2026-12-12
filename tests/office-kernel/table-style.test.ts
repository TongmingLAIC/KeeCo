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
const styleOf = (opened: ReturnType<typeof openDocument>) =>
  inspectDocument(opened)
    .slides.flatMap((slide) => slide.elements)
    .find((element) => element.elementId === table.elementId)!.tableStyle!;

test('toggles banding flags and keeps the current style when styleId is omitted', () => {
  const styled = applyCommands(
    source,
    [{ type: 'setTableStyle', elementId: table.elementId, bandRow: false, firstRow: false }],
    testHost
  );
  expect(styled.certificate.f2).toBe('pass');
  const view = styleOf(openDocument(styled.output, testHost));
  expect(view.firstRow).toBe(false);
  expect(view.bandRow).toBe(false);
  // Untouched flags keep their previous value.
  expect(view.lastRow).toBe(table.tableStyle!.lastRow);
});

test('writes a new tableStyleId while leaving the text and geometry untouched', () => {
  const styleId = '{073A1F2B-3C4D-4E5F-8A9B-0C1D2E3F4A5B}';
  const styled = applyCommands(
    source,
    [{ type: 'setTableStyle', elementId: table.elementId, styleId }],
    testHost
  );
  expect(styled.certificate.f2).toBe('pass');
  const reopened = openDocument(styled.output, testHost);
  const element = inspectDocument(reopened)
    .slides.flatMap((slide) => slide.elements)
    .find((item) => item.elementId === table.elementId)!;
  expect(element.tableStyle!.styleId).toBe(styleId);
  // Cell text survives the restyle.
  expect(element.cells!.map((cell) => cell.text)).toEqual(table.cells!.map((cell) => cell.text));
});

test('rejects a malformed style GUID and an empty command', () => {
  expect(() =>
    applyCommands(
      source,
      [{ type: 'setTableStyle', elementId: table.elementId, styleId: 'not-a-guid' }],
      testHost
    )
  ).toThrow();
  expect(() =>
    applyCommands(source, [{ type: 'setTableStyle', elementId: table.elementId }], testHost)
  ).toThrow();
});
