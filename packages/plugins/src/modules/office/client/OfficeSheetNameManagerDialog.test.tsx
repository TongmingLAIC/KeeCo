import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetNameManagerDialog } from './OfficeSheetNameManagerDialog';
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

const names = [
  { name: '税率', refersTo: 'Data!$A$1' },
  { name: 'Total', refersTo: 'SUM(Data!$B$1:$B$2)' }
];

it('adds a new defined name with the typed target', () => {
  const run = vi.fn();
  render(<OfficeSheetNameManagerDialog session={session(run)} names={[]} onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
    target: { value: '税率' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '引用位置' }), {
    target: { value: 'Data!$A$1:$B$2' }
  });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setDefinedName', name: '税率', refersTo: 'Data!$A$1:$B$2' }]
  });
});

it('edits an existing name and saves the changed target', () => {
  const run = vi.fn();
  render(<OfficeSheetNameManagerDialog session={session(run)} names={names} onClose={vi.fn()} />);
  const edits = screen.getAllByRole('button', { name: '编辑' });
  fireEvent.click(edits[0]!);
  expect((screen.getByRole('textbox', { name: '名称' }) as HTMLInputElement).value).toBe('税率');
  fireEvent.change(screen.getByRole('textbox', { name: '引用位置' }), {
    target: { value: 'Data!$B$9' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setDefinedName', name: '税率', refersTo: 'Data!$B$9' }]
  });
});

it('deletes a name', () => {
  const run = vi.fn();
  render(<OfficeSheetNameManagerDialog session={session(run)} names={names} onClose={vi.fn()} />);
  fireEvent.click(screen.getAllByRole('button', { name: '删除' })[1]!);
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'deleteDefinedName', name: 'Total' }]
  });
});

it('disables add for an invalid or colliding name and for a locked session', () => {
  const run = vi.fn();
  render(<OfficeSheetNameManagerDialog session={session(run)} names={names} onClose={vi.fn()} />);
  const add = () => screen.getByRole('button', { name: '添加' }) as HTMLButtonElement;
  expect(add().disabled).toBe(true);
  // A1 is a cell reference, not a legal name.
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'A1' } });
  fireEvent.change(screen.getByRole('textbox', { name: '引用位置' }), {
    target: { value: 'Data!$A$1' }
  });
  expect(add().disabled).toBe(true);
  // An existing name collides.
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: '税率' } });
  expect(add().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'New' } });
  expect(add().disabled).toBe(false);
});

it('shows the empty state and refuses to run while busy', () => {
  const run = vi.fn();
  const busy = { run, busy: true } as unknown as OfficeSession;
  render(<OfficeSheetNameManagerDialog session={busy} names={[]} onClose={vi.fn()} />);
  expect(screen.getByText('还没有定义名称')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'X' } });
  fireEvent.change(screen.getByRole('textbox', { name: '引用位置' }), {
    target: { value: 'Data!$A$1' }
  });
  expect((screen.getByRole('button', { name: '添加' }) as HTMLButtonElement).disabled).toBe(true);
  expect(run).not.toHaveBeenCalled();
});
