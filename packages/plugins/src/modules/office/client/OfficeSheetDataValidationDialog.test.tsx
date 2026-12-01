import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetDataValidationDialog } from './OfficeSheetDataValidationDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const range = { address: 'B2:B5' };

function session(run = vi.fn()) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

it('splits options on newlines and commas into a list validation', () => {
  const run = vi.fn();
  const close = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={close}
    />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '下拉选项' }), {
    target: { value: '是\n否, 待定\n' }
  });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setDataValidation',
        sheetId: 's1',
        range: 'B2:B5',
        kind: 'list',
        values: ['是', '否', '待定']
      }
    ]
  });
  expect(close).toHaveBeenCalled();
});

it('clears the dropdown with kind none', () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '清除下拉' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setDataValidation', sheetId: 's1', range: 'B2:B5', kind: 'none' }]
  });
});

it('keeps the confirm button disabled without options and caps the count', () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirm().disabled).toBe(true);
  const tooMany = Array.from({ length: 33 }, (_, index) => `项${index}`).join('\n');
  fireEvent.change(screen.getByRole('textbox', { name: '下拉选项' }), {
    target: { value: tooMany }
  });
  expect(confirm().disabled).toBe(true);
  expect(screen.getByText('最多 32 个选项')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '下拉选项' }), {
    target: { value: '一\n二' }
  });
  expect(confirm().disabled).toBe(false);
});

it('refuses to submit while the session is busy', () => {
  const run = vi.fn();
  const busy = { run, busy: true } as unknown as OfficeSession;
  render(
    <OfficeSheetDataValidationDialog sheetId="s1" range={range} session={busy} onClose={vi.fn()} />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '下拉选项' }), { target: { value: '一' } });
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '清除下拉' }));
  expect(run).not.toHaveBeenCalled();
});
