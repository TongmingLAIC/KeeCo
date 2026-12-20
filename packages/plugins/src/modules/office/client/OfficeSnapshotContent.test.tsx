import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import type { ReadOfficeSnapshot } from '@keeco/shared/api/office-snapshot';
import { OfficeSnapshotContent } from './OfficeSnapshotContent';

afterEach(cleanup);

it('renders 1-based sheet snapshot column headers and cell addresses across windows', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '预算表', rowCount: 100, columnCount: 40, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async (_operation, input) => {
    const target = input?.target as
      { sheetId: string; rowStart: number; columnStart: number } | undefined;
    const cells =
      target?.columnStart === 21
        ? [
            { cell: 'U51', value: 'U51-值' },
            { cell: 'AN51', value: 'AN51-值' }
          ]
        : [
            { cell: 'A1', value: 'A1-值' },
            { cell: 'T1', value: 'T1-值' }
          ];
    return {
      ...view,
      result: {
        inspect: {
          kind: 'xlsx',
          sheets: [{ sheetId: 's1', name: '预算表', rowCount: 100, columnCount: 40, cells }]
        }
      }
    };
  });

  render(<OfficeSnapshotContent view={view} read={read} />);

  await screen.findByText('A1-值');
  const initialHeaders = Array.from(document.querySelectorAll('thead th'))
    .slice(1)
    .map((header) => header.textContent);
  expect(initialHeaders[0]).toBe('A');
  expect(initialHeaders[19]).toBe('T');
  const firstRowCells = Array.from(document.querySelectorAll('tbody tr:first-child td')).map(
    (cell) => cell.textContent
  );
  expect(firstRowCells[0]).toBe('A1-值');
  expect(firstRowCells[19]).toBe('T1-值');

  fireEvent.change(screen.getByRole('textbox', { name: '快照单元格地址' }), {
    target: { value: 'U51' }
  });
  fireEvent.click(screen.getByRole('button', { name: '定位' }));

  await waitFor(() => expect(screen.getByText('U51-值')).toBeTruthy());
  const shiftedHeaders = Array.from(document.querySelectorAll('thead th'))
    .slice(1)
    .map((header) => header.textContent);
  expect(shiftedHeaders[0]).toBe('U');
  expect(shiftedHeaders[19]).toBe('AN');
  const shiftedRowCells = Array.from(document.querySelectorAll('tbody tr:first-child td')).map(
    (cell) => cell.textContent
  );
  expect(shiftedRowCells[0]).toBe('U51-值');
  expect(shiftedRowCells[19]).toBe('AN51-值');
});

it('applies a snapshot cell strike, vertical alignment and wrap', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            cells: [
              {
                cell: 'A1',
                value: '删除文本',
                format: { strike: true, vertical: 'center', wrapText: true }
              }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const cell = (await screen.findByText('删除文本')).closest('td') as HTMLTableCellElement;
  // Strike and wrap ride on the text span; vertical alignment rides on the cell.
  const text = cell.querySelector('span') as HTMLSpanElement;
  expect(text.style.textDecorationLine).toBe('line-through');
  expect(cell.style.verticalAlign).toBe('middle');
  expect(text.style.whiteSpace).toBe('pre-wrap');
});

it('shrinks a snapshot shrinkToFit cell onto one line', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            cells: [
              {
                cell: 'A1',
                value: '一段很长的文字',
                format: { shrinkToFit: true, fontSizePt: 20 }
              }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const cell = (await screen.findByText('一段很长的文字')).closest('td') as HTMLTableCellElement;
  const text = cell.querySelector('span') as HTMLSpanElement;
  expect(text.style.whiteSpace).toBe('nowrap');
  expect(text.style.fontSize).toBe('17pt');
});

it('aligns an unformatted snapshot cell to the bottom like Excel', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            cells: [{ cell: 'A1', value: '默认' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const cell = (await screen.findByText('默认')).closest('td') as HTMLTableCellElement;
  // Excel's default cell vertical alignment is bottom, matching the grid and print.
  expect(cell.style.verticalAlign).toBe('bottom');
});

it('collapses a merged area into one spanning snapshot cell', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            mergedCells: ['A1:B1'],
            cells: [{ cell: 'A1', value: '合并标题' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const title = (await screen.findByText('合并标题')).closest('td') as HTMLTableCellElement;
  expect(title.colSpan).toBe(2);
  const firstBodyRow = document.querySelector('tbody tr') as HTMLElement;
  // A1 spans the first two columns; the rest of the 20-column window is empty.
  expect(firstBodyRow.querySelectorAll('td')).toHaveLength(19);
  expect((firstBodyRow.querySelector('td') as HTMLTableCellElement).colSpan).toBe(2);
});

it('spans a snapshot merge only over the rows that actually show', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 2, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 2,
            mergedCells: ['A1:A3'],
            hiddenRows: [2],
            cells: [{ cell: 'A1', value: '合并' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const title = (await screen.findByText('合并')).closest('td') as HTMLTableCellElement;
  // Row 2 is hidden, so the merge spans the two shown rows.
  expect(title.rowSpan).toBe(2);
});

it('spans a snapshot merge only over the columns that actually show', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 2, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 2,
            columnCount: 3,
            mergedCells: ['A1:C1'],
            hiddenColumns: ['B'],
            cells: [{ cell: 'A1', value: '合并' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const title = (await screen.findByText('合并')).closest('td') as HTMLTableCellElement;
  // Column B is hidden, so the merge spans A and C only.
  expect(title.colSpan).toBe(2);
});

it('shows a snapshot merge whose stored anchor sits on a hidden row', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 2, columnCount: 2, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 2,
            columnCount: 2,
            // The merge's stored top-left (A1) is on a hidden row, so the value
            // must anchor on the first shown row instead of vanishing.
            mergedCells: ['A1:B2'],
            hiddenRows: [1],
            cells: [{ cell: 'A1', value: '合并' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const title = (await screen.findByText('合并')).closest('td') as HTMLTableCellElement;
  // Only row 2 shows, so the merge spans that one row and both columns.
  expect(title.rowSpan).toBe(1);
  expect(title.colSpan).toBe(2);
});

it('sizes snapshot columns and rows by their stored widths and heights', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            columnWidths: { A: 20 },
            // Row 2 has height 0: sheetFormatPr@zeroHeight collapsed it.
            rowHeights: { 1: 30, 2: 0 },
            cells: [{ cell: 'A1', value: 'A1-值' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  const cols = document.querySelectorAll('colgroup col');
  // First col is the row-number gutter; A is the first data column.
  expect((cols[1] as HTMLElement).style.width).toBe('145px');
  const bodyRows = document.querySelectorAll('tbody tr');
  expect((bodyRows[0] as HTMLElement).style.height).toBe('30pt');
  // A zero height is a collapsed row, not a missing one, so it stays 0pt.
  expect((bodyRows[1] as HTMLElement).style.height).toBe('0pt');
});

it('sizes snapshot columns by sheetFormatPr@defaultColWidth when they have no stored width', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            defaultColumnWidth: 12,
            cells: [{ cell: 'A1', value: 'A1-值' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  const cols = document.querySelectorAll('colgroup col');
  // 12 * 7 + 5 = 89px; A is the first data column after the row-number gutter.
  expect((cols[1] as HTMLElement).style.width).toBe('89px');
});

it('shows a snapshot sheet chart below the value grid', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '图表表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '图表表',
            rowCount: 3,
            columnCount: 3,
            cells: [{ cell: 'A1', value: '数据' }],
            charts: [
              {
                chartId: 'rId1',
                name: 'Chart 1',
                title: '销量',
                row: 1,
                column: 1,
                offsetX: 0,
                offsetY: 0,
                svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
              }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('数据');
  const gallery = document.querySelector('.office-snapshot-charts') as HTMLElement;
  expect(gallery).toBeTruthy();
  const image = gallery.querySelector('img') as HTMLImageElement;
  expect(image.getAttribute('alt')).toBe('销量');
  expect(image.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true);
  expect(gallery.textContent).toContain('销量');
});

it('names the deleted chart sources in the snapshot chart label', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '图表表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '图表表',
            rowCount: 3,
            columnCount: 3,
            cells: [{ cell: 'A1', value: '数据' }],
            charts: [
              {
                chartId: 'rId1',
                name: 'Chart 1',
                title: '销量',
                row: 1,
                column: 1,
                offsetX: 0,
                offsetY: 0,
                svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
                titleSourceDeleted: true,
                dataSourceDeleted: ['系列 1']
              }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('数据');
  const image = document.querySelector('.office-snapshot-charts img') as HTMLImageElement;
  // The snapshot label names the deleted sources, matching the grid.
  expect(image.getAttribute('alt')).toBe('销量（数据源已删除：标题、系列 1）');
});

it('notes a snapshot cell whose text was only partially loaded', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            cells: [{ cell: 'A1', value: '很长', truncated: true }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('很长');
  expect(screen.getByText('内容未完整载入')).toBeTruthy();
});

it('notes a snapshot sheet whose loaded window is only part of the table', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 500, columnCount: 60, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 500,
            columnCount: 60,
            truncated: true,
            cells: [{ cell: 'A1', value: '表头' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('表头');
  expect(screen.getByText(/只显示已载入的区域/)).toBeTruthy();
  // A fully loaded sheet shows no such warning.
  cleanup();
  const complete = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 500,
            columnCount: 60,
            cells: [{ cell: 'A1', value: '表头' }]
          }
        ]
      }
    }
  }));
  const second = render(<OfficeSnapshotContent view={view} read={complete} />);
  await screen.findByText('表头');
  expect(second.container.textContent).not.toContain('只显示已载入的区域');
});

it('shows the formula or hides a zero in the snapshot per the sheet view', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            showFormulas: true,
            showZeros: false,
            cells: [
              { cell: 'A1', value: '3', formula: '1+2' },
              { cell: 'B1', value: '0', rawValue: '0' }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('=1+2');
  const texts = Array.from(document.querySelectorAll('tbody tr:first-child td')).map(
    (cell) => cell.textContent
  );
  expect(texts[0]).toBe('=1+2');
  expect(texts[1]).toBe('');
});

it('lays out the snapshot right-to-left when the sheet sets rightToLeft', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            rightToLeft: true,
            cells: [{ cell: 'A1', value: 'A1-值' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  const table = document.querySelector('.office-snapshot-grid table') as HTMLTableElement;
  expect(table.style.direction).toBe('rtl');
});

it('drops the snapshot row and column headers when the sheet hides them', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 5, columnCount: 5, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 5,
            columnCount: 5,
            showRowColHeaders: false,
            cells: [{ cell: 'A1', value: 'A1-值' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  expect(document.querySelector('.office-snapshot-grid thead')).toBeNull();
  expect(document.querySelector('.office-snapshot-grid tbody th')).toBeNull();
});

it('omits hidden snapshot rows and columns, including auto-filter-hidden rows', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            hiddenRows: [2],
            hiddenColumns: ['B'],
            cells: [
              { cell: 'A1', value: 'A1-值' },
              { cell: 'B1', value: 'B1-值' },
              { cell: 'A2', value: 'A2-值' }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  expect(screen.queryByText('B1-值')).toBeNull();
  expect(screen.queryByText('A2-值')).toBeNull();
  // The hidden column B header is gone; A and C remain.
  const headers = Array.from(document.querySelectorAll('thead th'))
    .slice(1)
    .map((th) => th.textContent);
  expect(headers).not.toContain('B');
  expect(headers[0]).toBe('A');
  expect(headers[1]).toBe('C');
});

it('rotates, indents and aligns a snapshot cell by its format', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            cells: [
              { cell: 'A1', value: '旋转', format: { textRotation: 45, indent: 2 } },
              { cell: 'B1', value: '上标', format: { vertAlign: 'superscript' } }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('旋转');
  expect(document.querySelector('[data-cell-rotation="45"]')).not.toBeNull();
  const rotated = document.querySelector('[data-cell-rotation="45"] span') as HTMLSpanElement;
  expect(rotated.style.paddingInlineStart).toBe('6ch');
  // A superscript raises the run's text span, not the whole cell box.
  const superSpan = screen.getByText('上标') as HTMLSpanElement;
  expect(superSpan.style.verticalAlign).toBe('super');
  const superCell = superSpan.closest('td') as HTMLTableCellElement;
  expect(superCell.style.verticalAlign).toBe('bottom');
});

it('styles a linked snapshot cell as a link', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 1, columnCount: 1, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 1,
            columnCount: 1,
            cells: [{ cell: 'A1', value: '官网', hyperlink: 'https://example.com' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const link = await screen.findByText('官网');
  expect(link.tagName).toBe('SPAN');
  expect(link.style.textDecorationLine).toBe('underline');
  expect(link.title).toBe('https://example.com');
});

it('omits a hidden worksheet from the snapshot tab strip', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's1', name: '隐藏表', visibility: 'hidden', rowCount: 1, cells: [] },
          { sheetId: 's2', name: '可见表', rowCount: 1, cells: [] }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's2', name: '可见表', rowCount: 1, cells: [{ cell: 'A1', value: 'A1-值' }] }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('可见表');
  expect(screen.queryByText('隐藏表')).toBeNull();
});

it('hides the snapshot gridlines when the sheet turns them off', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            showGridLines: false,
            cells: [{ cell: 'A1', value: 'A1-值' }]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('A1-值');
  const table = document.querySelector('.office-snapshot-grid table') as HTMLTableElement;
  expect(table.classList.contains('is-gridlines-hidden')).toBe(true);
});

it('draws a snapshot cell border with its weight and style', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 3, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 3,
            cells: [
              { cell: 'A1', value: '粗边框', format: { border: 'medium' } },
              { cell: 'B1', value: '无边框' }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const bordered = (await screen.findByText('粗边框')).closest('td') as HTMLTableCellElement;
  expect(bordered.style.border).toBe('2px solid');
  const plain = screen.getByText('无边框').closest('td') as HTMLTableCellElement;
  expect(plain.style.border).toBe('');
});

it('paints a snapshot cell with its Excel table style banding and header emphasis', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '表', rowCount: 3, columnCount: 2, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '表',
            rowCount: 3,
            columnCount: 2,
            tables: [
              {
                name: 'Sales',
                ref: 'A1:B3',
                style: 'TableStyleMedium2',
                headerRows: 1,
                totalRows: 0,
                rowStripes: true,
                columnStripes: false,
                firstColumn: false,
                lastColumn: false,
                styleRules: [
                  { type: 'headerRow', size: 1, format: { bold: true, fillColor: '#112233' } },
                  { type: 'firstRowStripe', size: 1, format: { fillColor: '#DDEEFF' } },
                  { type: 'secondRowStripe', size: 1, format: { fillColor: '#FFFFFF' } }
                ]
              }
            ],
            cells: [
              { cell: 'A1', value: '产品' },
              { cell: 'A2', value: '铅笔' },
              { cell: 'B2', value: '120', format: { fillColor: '#000001' } }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  // The header row inherits the table's header style: its fill paints the cell
  // and its bold weight the text.
  const headerText = await screen.findByText('产品');
  const header = headerText.closest('td') as HTMLTableCellElement;
  expect(header.style.backgroundColor).toBe('rgb(17, 34, 51)');
  expect((headerText as HTMLElement).style.fontWeight).toBe('700');
  // The first body row falls on the first stripe.
  const stripe = screen.getByText('铅笔').closest('td') as HTMLTableCellElement;
  expect(stripe.style.backgroundColor).toBe('rgb(221, 238, 255)');
  // A cell's own fill overrides the table stripe it sits on.
  const overridden = screen.getByText('120').closest('td') as HTMLTableCellElement;
  expect(overridden.style.backgroundColor).toBe('rgb(0, 0, 1)');
});

it('shows a colored dot on a snapshot sheet tab that sets a tab color', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's1', name: '红色表', tabColor: '#ff0000', rowCount: 1, cells: [] },
          { sheetId: 's2', name: '普通表', rowCount: 1, cells: [] }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '红色表', tabColor: '#ff0000', rowCount: 1, cells: [] }]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('红色表');
  const redTab = screen.getByText('红色表').closest('button') as HTMLElement;
  const dot = [...redTab.querySelectorAll('span')].find((span) => span.style.backgroundColor)!;
  expect(dot.style.backgroundColor).toBe('rgb(255, 0, 0)');
  const plainTab = screen.getByText('普通表').closest('button') as HTMLElement;
  expect([...plainTab.querySelectorAll('span')].some((span) => span.style.backgroundColor)).toBe(
    false
  );
});

it('keeps the selected snapshot slide when its position changes', async () => {
  const snapshot = (version: number, ids: string[]): OfficeDocument => ({
    documentId: 'slides',
    version,
    digest: 'digest-' + version,
    format: 'pptx',
    result: { inspect: { kind: 'pptx', slides: ids.map((slideId) => ({ slideId, elements: [] })) } }
  });
  const initial = snapshot(1, ['first', 'selected']);
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...initial,
    result: { svg: '<svg xmlns="http://www.w3.org/2000/svg" />' }
  }));
  const { rerender } = render(<OfficeSnapshotContent view={initial} read={read} />);
  await screen.findByRole('img', { name: '快照第 1 页' });
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByRole('img', { name: '快照第 2 页' });
  rerender(
    <OfficeSnapshotContent view={snapshot(2, ['added', 'first', 'selected'])} read={read} />
  );
  expect(await screen.findByRole('img', { name: '快照第 3 页' })).toBeTruthy();
  expect(read).toHaveBeenLastCalledWith('render', { slideId: 'selected' }, expect.any(AbortSignal));
});

it('paints the document background behind each snapshot page', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        documentBackground: '#f5e6c8',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('正文');
  const article = document.querySelector('article') as HTMLElement;
  expect(article.style.background).toBe('rgb(245, 230, 200)');
});

it('pulls snapshot header and footer to their edge distances', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageLayout: {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595.3,
          heightPt: 841.9,
          marginTopPt: 72,
          marginBottomPt: 72,
          marginLeftPt: 90,
          marginRightPt: 90,
          headerDistancePt: 36,
          footerDistancePt: 40
        },
        pageStories: [
          { header: [{ runs: [{ text: '页眉' }] }], footer: [{ runs: [{ text: '页脚' }] }] }
        ],
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('正文');
  const header = document.querySelector('.office-word-story.is-header') as HTMLElement;
  const footer = document.querySelector('.office-word-story.is-footer') as HTMLElement;
  expect(header.style.marginTop).toBe('-36pt');
  expect(footer.style.marginBottom).toBe('-32pt');
});

it('shows the page header and footer stories in the snapshot', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageStories: [
          {
            header: [{ runs: [{ text: '页眉文字' }] }],
            footer: [{ runs: [{ text: '页脚文字' }] }]
          }
        ],
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('正文');
  expect(screen.getByText('页眉文字')).toBeTruthy();
  expect(screen.getByText('页脚文字')).toBeTruthy();
});

it('reads a section break page header and footer from the same section', async () => {
  // A page that spans a section break (no page break) must take both stories
  // from the section it opens with, matching the paper.
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageStories: [
          {
            header: [{ runs: [{ text: '第一节页眉' }] }],
            footer: [{ runs: [{ text: '第一节页脚' }] }]
          },
          {
            header: [{ runs: [{ text: '第二节页眉' }] }],
            footer: [{ runs: [{ text: '第二节页脚' }] }]
          }
        ],
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '第一节正文', sectionIndex: 0 },
          { blockId: 'p2', type: 'paragraph', text: '第二节正文', sectionIndex: 1 }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('第一节正文');
  // Both blocks share one page; its opening section is the first, so both the
  // header and footer show the first section's stories.
  expect(screen.getByText('第一节页眉')).toBeTruthy();
  expect(screen.getByText('第一节页脚')).toBeTruthy();
  expect(screen.queryByText('第二节页脚')).toBeNull();
});

it('frames a snapshot page with the section margins and page border', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageLayout: {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595.3,
          heightPt: 841.9,
          marginTopPt: 72,
          marginBottomPt: 64,
          marginLeftPt: 90,
          marginRightPt: 80,
          pageBorder: 'box'
        },
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('正文');
  const article = document.querySelector('article') as HTMLElement;
  expect(article.style.paddingTop).toBe('72pt');
  expect(article.style.paddingLeft).toBe('90pt');
  expect(article.style.paddingRight).toBe('80pt');
  expect(article.style.outline).toBe('1px solid currentColor');
});

it('adds the gutter and swaps margins on even pages when the section mirrors them', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageLayout: {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595.3,
          heightPt: 841.9,
          marginTopPt: 72,
          marginBottomPt: 64,
          marginLeftPt: 90,
          marginRightPt: 80,
          gutterPt: 10,
          mirrorMargins: true
        },
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '第一页' },
          { blockId: 'p2', type: 'paragraph', text: '第二页', pageBreakBefore: true }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('第一页');
  const articles = document.querySelectorAll('article');
  expect(articles.length).toBe(2);
  // The odd page puts the gutter on the left margin; the even page mirrors it.
  expect((articles[0] as HTMLElement).style.paddingLeft).toBe('100pt');
  expect((articles[0] as HTMLElement).style.paddingRight).toBe('80pt');
  expect((articles[1] as HTMLElement).style.paddingLeft).toBe('80pt');
  expect((articles[1] as HTMLElement).style.paddingRight).toBe('100pt');
});

it('flows the snapshot body into the section columns with their gap', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageLayout: {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595.3,
          heightPt: 841.9,
          marginTopPt: 72,
          marginBottomPt: 64,
          marginLeftPt: 90,
          marginRightPt: 90,
          columns: 2,
          columnSpacePt: 24
        },
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '第一段' },
          { blockId: 'p2', type: 'paragraph', text: '第二段' }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('第一段');
  // The body block flows into two columns; the footnotes stay full width.
  const body = (document.querySelector('article > div') as HTMLElement).style;
  expect(body.columnCount).toBe('2');
  expect(body.columnGap).toBe('24pt');
});

it('breaks a snapshot paragraph into the next section column', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '本栏' },
          { blockId: 'p2', type: 'paragraph', text: '下一栏', columnBreak: true }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('下一栏');
  const broken = screen.getByText('下一栏').closest('p') as HTMLElement;
  expect(broken.style.breakAfter).toBe('column');
  const normal = screen.getByText('本栏').closest('p') as HTMLElement;
  expect(normal.style.breakAfter).toBe('');
});

it('marks a footnote reference and lists its text at the page foot', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        notes: [{ id: 1, kind: 'footnote', text: '脚注正文' }],
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '正文',
            runs: [{ text: '正文', note: { kind: 'footnote', id: 1 } }]
          }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('正文');
  const marker = document.querySelector('.office-word-note-ref') as HTMLElement;
  expect(marker.textContent).toBe('1');
  const footnotes = document.querySelector('.office-word-present-footnotes') as HTMLElement;
  expect(footnotes.textContent).toContain('脚注正文');
});

it('indents a nested list item by its level in the snapshot', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '二级条目',
            list: { label: '2.1', level: 2, format: 'decimal' }
          }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  const item = (await screen.findByText('二级条目')).closest('p') as HTMLParagraphElement;
  expect(item.style.paddingInlineStart).toBe('3em');
});

it('draws a horizontal paragraph rule under a snapshot paragraph that sets one', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '普通段落' },
          {
            blockId: 'p2',
            type: 'paragraph',
            text: '下边框段落',
            format: { border: 'horizontal' }
          },
          {
            blockId: 'p3',
            type: 'paragraph',
            text: '红色下边框段落',
            format: { border: 'horizontal', borderColor: '#FF0000' }
          }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('下边框段落');
  expect(
    (screen.getByText('下边框段落').closest('p') as HTMLParagraphElement).style.borderBottom
  ).toBe('1px solid');
  // A stored rule colour paints the line instead of the surrounding ink.
  expect(
    (screen.getByText('红色下边框段落').closest('p') as HTMLParagraphElement).style.borderBottom
  ).toBe('1px solid rgb(255, 0, 0)');
  expect(
    (screen.getByText('普通段落').closest('p') as HTMLParagraphElement).style.borderBottom
  ).toBe('');
});

it('surfaces the deferred calculation reason as the snapshot cell tooltip', async () => {
  const view: OfficeDocument = {
    documentId: 'sheet-doc',
    version: 1,
    digest: 'digest-1',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '汇总', rowCount: 2, columnCount: 2, cells: [] }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => ({
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '汇总',
            rowCount: 2,
            columnCount: 2,
            cells: [
              {
                cell: 'A1',
                value: '99',
                displayValue: '99',
                formula: '[1]Data!A1',
                calculation: 'deferred',
                calculationReason: '公式包含当前计算引擎不支持的引用、函数或结果类型。'
              }
            ]
          }
        ]
      }
    }
  }));
  render(<OfficeSnapshotContent view={view} read={read} />);
  const cell = (await screen.findByText('待重算')).closest('td') as HTMLTableCellElement;
  // The tooltip keeps the formula and explains why the result is deferred,
  // rather than the bare formula with no reason.
  expect(cell.title).toBe('=[1]Data!A1 · 公式包含当前计算引擎不支持的引用、函数或结果类型。');
});

it('vertically centers a snapshot page body when the section sets vAlign', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        pageLayout: {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          marginTopPt: 72,
          marginBottomPt: 72,
          marginLeftPt: 90,
          marginRightPt: 90,
          pageVerticalAlign: 'center',
          pageNumberFormat: 'decimal',
          pageNumberStart: 1
        },
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '居中正文' }]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  const paragraph = await screen.findByText('居中正文');
  const article = paragraph.closest('article') as HTMLElement;
  expect(article.style.display).toBe('flex');
  expect(article.style.flexDirection).toBe('column');
  // The body block stretches to fill the page and centers its content.
  const body = paragraph.closest('div') as HTMLDivElement;
  expect(body.style.justifyContent).toBe('center');
  // jsdom expands the flex shorthand.
  expect(body.style.flexGrow).toBe('1');
});

it('drops the space before a contextual-spacing snapshot paragraph after the first', async () => {
  const view: OfficeDocument = {
    documentId: 'doc',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '第一段',
            format: { spaceBeforePt: 12, contextualSpacing: true },
            runs: [{ text: '第一段' }]
          },
          {
            blockId: 'p2',
            type: 'paragraph',
            text: '第二段',
            format: { spaceBeforePt: 12, contextualSpacing: true },
            runs: [{ text: '第二段' }]
          }
        ]
      }
    }
  };
  const read = vi.fn<ReadOfficeSnapshot>(async () => view);
  render(<OfficeSnapshotContent view={view} read={read} />);
  await screen.findByText('第二段');
  const first = screen.getByText('第一段').closest('p') as HTMLParagraphElement;
  const second = screen.getByText('第二段').closest('p') as HTMLParagraphElement;
  expect(first.style.marginTop).toBe('12pt');
  expect(second.style.marginTop).toBe('0px');
});
