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
