import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetSizeDialog } from './OfficeSheetSizeDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const range = { top: 2, bottom: 3, left: 1, right: 2, address: 'A2:B3' };

function session(run = vi.fn()) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

it('applies the drafted row height to every row in the selection', () => {
  const run = vi.fn();
  const close = vi.fn();
  render(
    <OfficeSheetSizeDialog
      kind="row"
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={close}
    />
  );
  fireEvent.change(screen.getByRole('spinbutton', { name: '行高' }), { target: { value: '30' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setRowHeight', sheetId: 's1', row: 2, height: 30 },
      { type: 'setRowHeight', sheetId: 's1', row: 3, height: 30 }
    ]
  });
  expect(close).toHaveBeenCalled();
});

it('applies the drafted column width to every column in the selection', () => {
  const run = vi.fn();
  render(
    <OfficeSheetSizeDialog
      kind="column"
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  fireEvent.change(screen.getByRole('spinbutton', { name: '列宽' }), { target: { value: '20' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 20 },
      { type: 'setColumnWidth', sheetId: 's1', column: 'B', width: 20 }
    ]
  });
});

it('restores the default width without asking for a value', () => {
  const run = vi.fn();
  render(
    <OfficeSheetSizeDialog
      kind="defaultWidth"
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  expect(screen.queryByRole('spinbutton')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 8.43 },
      { type: 'setColumnWidth', sheetId: 's1', column: 'B', width: 8.43 }
    ]
  });
});

it('refuses to submit while the session is busy', () => {
  const run = vi.fn();
  const busy = { run, busy: true } as unknown as OfficeSession;
  render(
    <OfficeSheetSizeDialog kind="row" sheetId="s1" range={range} session={busy} onClose={vi.fn()} />
  );
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
});

it('refuses to submit when the parent editor is read-only or lacks the command', () => {
  const run = vi.fn();
  render(
    <OfficeSheetSizeDialog
      kind="column"
      sheetId="s1"
      range={range}
      session={session(run)}
      disabled
      onClose={vi.fn()}
    />
  );
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).not.toHaveBeenCalled();
});
