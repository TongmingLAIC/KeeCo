import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { selectOption } from '@keeco/shared/test/selectOption';
import { OfficeSheetDataValidationDialog } from './OfficeSheetDataValidationDialog';
import type { OfficeSession } from './useOfficeSession';

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (
      message: string,
      values: Record<string, string | number | null | undefined> = {}
    ) => message.replace(/{{(\w+)}}/g, (match, key: string) => String(values[key] ?? match))
  };
});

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

it('sends a listSource rule with the typed cell range', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '区域来源');
  // The inline options textarea gives way to a single range input.
  expect(screen.queryByRole('textbox', { name: '下拉选项' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '来源区域' }), {
    target: { value: '$A$1:$A$10' }
  });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setDataValidation',
        sheetId: 's1',
        range: 'B2:B5',
        kind: 'listSource',
        source: '$A$1:$A$10'
      }
    ]
  });
});

it('accepts a cross-sheet source and rejects a bare cell reference', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '区域来源');
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirm().disabled).toBe(true);
  // A single cell is not a range; the engine requires start:end.
  fireEvent.change(screen.getByRole('textbox', { name: '来源区域' }), {
    target: { value: '$A$1' }
  });
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '来源区域' }), {
    target: { value: '数据!$A$1:$A$10' }
  });
  expect(confirm().disabled).toBe(false);
  fireEvent.click(confirm());
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setDataValidation',
        sheetId: 's1',
        range: 'B2:B5',
        kind: 'listSource',
        source: '数据!$A$1:$A$10'
      }
    ]
  });
});

it('accepts quoted sheet names and rejects malformed sheet qualifiers', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '区域来源');
  const source = screen.getByRole('textbox', { name: '来源区域' });
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  fireEvent.change(source, { target: { value: "'Q1 Data'!$A$1:$A$10" } });
  expect(confirm().disabled).toBe(false);
  fireEvent.change(source, { target: { value: 'invalid sheet!$A$1:$A$10' } });
  expect(confirm().disabled).toBe(true);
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
  fireEvent.click(screen.getByRole('button', { name: '清除验证' }));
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
  fireEvent.click(screen.getByRole('button', { name: '清除验证' }));
  expect(run).not.toHaveBeenCalled();
});

it('sends a between whole-number rule with both bounds', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '整数');
  fireEvent.change(screen.getByRole('textbox', { name: '数值' }), { target: { value: '1' } });
  fireEvent.change(screen.getByRole('textbox', { name: '最大值' }), { target: { value: '100' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setDataValidation',
        sheetId: 's1',
        range: 'B2:B5',
        kind: 'whole',
        operator: 'between',
        value1: 1,
        value2: 100
      }
    ]
  });
});

it('omits value2 for a single-bound comparison', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '小数');
  await selectOption(screen.getByRole('combobox', { name: '条件' }), '大于');
  fireEvent.change(screen.getByRole('textbox', { name: '数值' }), { target: { value: '2.5' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setDataValidation',
        sheetId: 's1',
        range: 'B2:B5',
        kind: 'decimal',
        operator: 'greaterThan',
        value1: 2.5
      }
    ]
  });
});

it('keeps confirm disabled for a numeric rule without a bound', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetDataValidationDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '类型' }), '整数');
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '数值' }), { target: { value: 'abc' } });
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '数值' }), { target: { value: '5' } });
  // between still needs the upper bound.
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '最大值' }), { target: { value: '9' } });
  expect(confirm().disabled).toBe(false);
});
