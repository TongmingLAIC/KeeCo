// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetFilterMenu, filterColumnValues } from '../client/OfficeSheetFilterMenu';
import type { XlsxSheet } from '@keeco/shared/api/types/office';

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (message: string, values: Record<string, string> = {}) =>
      message.replace(/{{(\w+)}}/g, (_, key: string) => values[key] ?? `{{${key}}}`)
  };
});

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

afterEach(cleanup);

function sheet(overrides: Partial<XlsxSheet> = {}): XlsxSheet {
  return {
    sheetId: 's1',
    name: 'Data',
    rowCount: 4,
    autoFilter: 'A1:B4',
    cells: [
      { cell: 'A1', value: 'Status' },
      { cell: 'A2', value: 'Keep' },
      { cell: 'A3', value: 'Other' },
      { cell: 'A4', value: 'Keep' },
      { cell: 'B1', value: 'Count' },
      { cell: 'B2', value: '1' },
      { cell: 'B3', value: '2' },
      { cell: 'B4', value: '3' }
    ],
    ...overrides
  } as XlsxSheet;
}

it('lists the distinct data values of a column, skipping the header row', () => {
  // Column indices are 1-based: 1 = A (Status), 2 = B (Count).
  expect(filterColumnValues(sheet(), 2)).toEqual(['1', '2', '3']);
  expect(filterColumnValues(sheet(), 1)).toEqual(['Keep', 'Other']);
});

it('returns no options when the sheet has no auto filter', () => {
  expect(filterColumnValues(sheet({ autoFilter: undefined }), 1)).toEqual([]);
});

it('applies the checked values as a setFilterColumn payload', () => {
  const apply = vi.fn();
  // column 1 is A (Status): Keep / Other / Keep.
  render(
    <OfficeSheetFilterMenu
      sheet={sheet()}
      column={1}
      bounds={{ top: 1 }}
      current={undefined}
      disabled={false}
      onApply={apply}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '筛选 A 列' }));
  const menu = screen.getByRole('group', { name: '筛选 A 列' });
  // Uncheck "Other" so only "Keep" (and the always-present blank) is accepted.
  fireEvent.click(within(menu).getByRole('checkbox', { name: 'Other' }));
  fireEvent.click(within(menu).getByRole('button', { name: '应用筛选' }));
  expect(apply).toHaveBeenCalledTimes(1);
  expect(apply.mock.calls[0]![0]).toContain('Keep');
  expect(apply.mock.calls[0]![0]).not.toContain('Other');
});

it('clears the column filter when every value is cleared', () => {
  const apply = vi.fn();
  // column 2 is B (Count): 1 / 2 / 3.
  render(
    <OfficeSheetFilterMenu
      sheet={sheet()}
      column={2}
      bounds={{ top: 1 }}
      current={['1']}
      disabled={false}
      onApply={apply}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '筛选 B 列' }));
  const menu = screen.getByRole('group', { name: '筛选 B 列' });
  fireEvent.click(within(menu).getByRole('button', { name: '清除' }));
  fireEvent.click(within(menu).getByRole('button', { name: '应用筛选' }));
  expect(apply).toHaveBeenCalledWith([]);
});

it('disables the funnel when filtering is not available', () => {
  render(
    <OfficeSheetFilterMenu
      sheet={sheet()}
      column={2}
      bounds={{ top: 1 }}
      disabled
      onApply={() => {}}
    />
  );
  const button = screen.getByRole('button', { name: '筛选 B 列' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});
