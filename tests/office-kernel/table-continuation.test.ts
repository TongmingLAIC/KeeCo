import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { OfficeError } from '../../packages/office-kernel/src/protocol.js';
import { displayList } from '../../packages/office-kernel/src/render.js';
import {
  attr,
  directChildren,
  elementsByNs,
  NS,
  parseXml
} from '../../packages/office-kernel/src/xml.js';
import { capture } from './host.js';
import { testHost } from './host.js';

test('table inspection exposes exact dimensions and a failed edit can recover without losing other content', () => {
  const original = openDocument(createPresentation('验收标准'), testHost);
  const slideId = original.model.slides[0]!.slideId;
  const inserted = applyCommands(
    original,
    [
      {
        type: 'insertTable',
        slideId,
        clientRef: 'metrics',
        rows: 4,
        columns: 1,
        xEmu: 600000,
        yEmu: 1500000,
        cxEmu: 7000000,
        cyEmu: 2500000
      }
    ],
    testHost
  );
  const source = openDocument(inserted.output, testHost);
  const table = inspectDocument(source).slides[0]!.elements.find((item) => item.kind === 'table')!;
  expect(table.rowCount).toBe(4);
  expect(table.columnCount).toBe(1);
  expect(table.cells?.map((cell) => [cell.row, cell.column])).toEqual([
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0]
  ]);
  const failed = capture(() =>
    applyCommands(
      source,
      [{ type: 'setTableCell', elementId: table.elementId, row: 0, column: 1, text: '≥90%' }],
      testHost
    )
  );
  expect(failed).toBeInstanceOf(OfficeError);
  expect((failed as OfficeError).code).toBe('targetMissing');
  expect((failed as OfficeError).details).toEqual({
    elementId: table.elementId,
    row: 0,
    column: 1,
    rowCount: 4,
    columnCount: 1,
    indexBase: 0
  });
  const edited = applyCommands(
    source,
    [
      {
        type: 'setTableCell',
        elementId: table.elementId,
        row: 0,
        column: 0,
        text: '检索正确率 ≥90%'
      }
    ],
    testHost
  );
  const view = inspectDocument(openDocument(edited.output, testHost));
  expect(view.slides.length).toBe(1);
  expect(
    view.slides[0]!.elements.find((item) => item.elementId === table.elementId)?.cells?.[0]?.text
  ).toBe('检索正确率 ≥90%');
  expect(view.slides[0]!.elements[0]!.text).toBe('验收标准');
  expect(
    inspectDocument(source).slides[0]!.elements.find((item) => item.elementId === table.elementId)
      ?.cells?.[0]?.text
  ).toBe('');
  // A request to add a header and a second column must use a structural edit.
  const replaced = applyCommands(
    openDocument(edited.output, testHost),
    [
      { type: 'deleteElement', elementId: table.elementId },
      {
        type: 'insertTable',
        slideId,
        clientRef: 'two-columns',
        rows: 5,
        columns: 2,
        xEmu: table.xEmu,
        yEmu: table.yEmu,
        cxEmu: table.cxEmu,
        cyEmu: table.cyEmu
      },
      { type: 'setTableCell', elementId: 'two-columns', row: 0, column: 0, text: '指标' },
      { type: 'setTableCell', elementId: 'two-columns', row: 0, column: 1, text: '通过标准' }
    ],
    testHost
  );
  const result = inspectDocument(openDocument(replaced.output, testHost));
  const tables = result.slides[0]!.elements.filter((item) => item.kind === 'table');
  expect(tables.length).toBe(1);
  expect(tables[0]!.rowCount).toBe(5);
  expect(tables[0]!.columnCount).toBe(2);
  expect(tables[0]!.cells!.slice(0, 2).map((cell) => cell.text)).toEqual(['指标', '通过标准']);
  for (const rows of [0, 1.5, '5x']) {
    const invalid = capture(() =>
      applyCommands(
        original,
        [
          {
            type: 'insertTable',
            slideId,
            clientRef: 'invalid',
            rows,
            columns: 2,
            xEmu: 0,
            yEmu: 0,
            cxEmu: 1000000,
            cyEmu: 1000000
          }
        ] as never,
        testHost
      )
    );
    expect(invalid, `rows=${String(rows)}`).toBeInstanceOf(OfficeError);
  }
});

test('resizing a table scales native row heights and column widths before export and preview', () => {
  const original = openDocument(createPresentation('排期与待确认事项'), testHost);
  const slideId = original.model.slides[0]!.slideId;
  const inserted = applyCommands(
    original,
    [
      {
        type: 'insertTable',
        slideId,
        clientRef: 'schedule',
        rows: 5,
        columns: 4,
        xEmu: 600000,
        yEmu: 1500000,
        cxEmu: 8000000,
        cyEmu: 3000000
      },
      { type: 'setTableCell', elementId: 'schedule', row: 4, column: 0, text: '最早上线（待批准）' }
    ],
    testHost
  );
  const source = openDocument(inserted.output, testHost);
  const table = inspectDocument(source).slides[0]!.elements.find((item) => item.kind === 'table')!;
  const resized = applyCommands(
    source,
    [
      {
        type: 'setTransform',
        elementId: table.elementId,
        xEmu: 600000,
        yEmu: 1500000,
        cxEmu: 6000001,
        cyEmu: 2000003
      }
    ],
    testHost
  );
  const reloaded = openDocument(resized.output, testHost);
  const part = reloaded.model.slides[0]!.partName;
  const native = elementsByNs(parseXml(reloaded.parts.get(part)!), NS.drawing, 'tbl')[0]!;
  const heights = directChildren(native, NS.drawing, 'tr').map((row) => Number(attr(row, 'h')));
  const grid = directChildren(native, NS.drawing, 'tblGrid')[0]!;
  const widths = directChildren(grid, NS.drawing, 'gridCol').map((col) => Number(attr(col, 'w')));
  expect(
    heights.reduce((a, b) => a + b, 0),
    'native table rows must fit the new frame exactly'
  ).toBe(2000003);
  expect(
    widths.reduce((a, b) => a + b, 0),
    'native table columns must fit the new frame exactly'
  ).toBe(6000001);
  expect([...heights, ...widths].every((value) => Number.isSafeInteger(value) && value > 0)).toBe(
    true
  );
  const view = inspectDocument(reloaded).slides[0]!.elements.find(
    (item) => item.elementId === table.elementId
  )!;
  expect(view.cells?.find((cell) => cell.row === 4 && cell.column === 0)?.text).toBe(
    '最早上线（待批准）'
  );
  const drawn = displayList(reloaded.model, slideId, reloaded.parts).items.find(
    (item) => item.table
  )!;
  expect(
    Math.abs(drawn.table!.rows.reduce((sum, row) => sum + row.height, 0) - drawn.height) < 0.00001,
    'preview rows must not cover the confirmation list below the resized frame'
  ).toBe(true);
  expect(resized.certificate.f1).toBe('pass');
  expect(resized.certificate.f2).toBe('pass');
  const expanded = applyCommands(
    reloaded,
    [
      {
        type: 'setTransform',
        elementId: table.elementId,
        xEmu: 700000,
        yEmu: 1400000,
        cxEmu: 18000003,
        cyEmu: 6000009
      }
    ],
    testHost
  );
  const expandedDoc = openDocument(expanded.output, testHost);
  const expandedTable = elementsByNs(parseXml(expandedDoc.parts.get(part)!), NS.drawing, 'tbl')[0]!;
  expect(
    directChildren(expandedTable, NS.drawing, 'tr').map((row) => Number(attr(row, 'h'))),
    'nonuniform native row proportions survive later resizing'
  ).toEqual(heights.map((value) => value * 3));
  const tooSmall = capture(() =>
    applyCommands(
      reloaded,
      [
        {
          type: 'setTransform',
          elementId: table.elementId,
          xEmu: 600000,
          yEmu: 1500000,
          cxEmu: 1,
          cyEmu: 1
        }
      ],
      testHost
    )
  );
  expect(tooSmall).toBeInstanceOf(OfficeError);
  expect((tooSmall as OfficeError).code).toBe('operationInvalid');
  expect(
    inspectDocument(reloaded).slides[0]!.elements.find((item) => item.elementId === table.elementId)
      ?.cyEmu,
    'failed resize must not mutate the original document'
  ).toBe(2000003);
});
