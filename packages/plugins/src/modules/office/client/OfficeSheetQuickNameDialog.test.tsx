import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetQuickNameDialog, quickNameReference } from './OfficeSheetQuickNameDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

function session(run = vi.fn()) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

const range = { top: 2, bottom: 4, left: 1, right: 3 };

it('builds an absolute sheet-qualified reference for the selection', () => {
  expect(quickNameReference('Data', range)).toBe("'Data'!$A$2:$C$4");
  // A quote in the sheet name doubles, matching Excel's escaping.
  expect(quickNameReference("O'Brien", { top: 1, bottom: 1, left: 1, right: 1 })).toBe(
    "'O''Brien'!$A$1:$A$1"
  );
});

it('creates a defined name pointing at the current selection', () => {
  const run = vi.fn();
  render(
    <OfficeSheetQuickNameDialog
      session={session(run)}
      sheetName="Data"
      range={range}
      names={[]}
      onClose={vi.fn()}
    />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
    target: { value: '税率' }
  });
  fireEvent.click(screen.getByRole('button', { name: '创建' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setDefinedName', name: '税率', refersTo: "'Data'!$A$2:$C$4" }]
  });
});

it('disables create for an invalid or colliding name', () => {
  const run = vi.fn();
  render(
    <OfficeSheetQuickNameDialog
      session={session(run)}
      sheetName="Data"
      range={range}
      names={[{ name: '税率', refersTo: "'Data'!$A$1" }]}
      onClose={vi.fn()}
    />
  );
  const create = () => screen.getByRole('button', { name: '创建' }) as HTMLButtonElement;
  expect(create().disabled).toBe(true);
  // A1 reads as a cell reference, not a legal name.
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'A1' } });
  expect(create().disabled).toBe(true);
  // An existing name collides.
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: '税率' } });
  expect(create().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'New' } });
  expect(create().disabled).toBe(false);
});

it('treats defined-name collisions as case-insensitive', () => {
  render(
    <OfficeSheetQuickNameDialog
      session={session()}
      sheetName="Data"
      range={range}
      names={[{ name: 'TaxRate', refersTo: "'Data'!$A$1" }]}
      onClose={vi.fn()}
    />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
    target: { value: 'taxrate' }
  });
  expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
});

it('refuses to run while the session is busy', () => {
  const run = vi.fn();
  const busy = { run, busy: true } as unknown as OfficeSession;
  render(
    <OfficeSheetQuickNameDialog
      session={busy}
      sheetName="Data"
      range={range}
      names={[]}
      onClose={vi.fn()}
    />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'X' } });
  expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
  expect(run).not.toHaveBeenCalled();
});
