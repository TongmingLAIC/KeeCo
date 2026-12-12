import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { selectOption } from '@keeco/shared/test/selectOption';
import { OfficeSheetConditionalFormatDialog } from './OfficeSheetConditionalFormatDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const range = { address: 'B2:B10' };

function session(run = vi.fn()) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

it('sends a greaterThan rule with the typed value and fill', () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  fireEvent.change(screen.getByRole('textbox', { name: '值' }), { target: { value: '100' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { operator: 'greaterThan', value1: '100', fill: '#FFEB3B' }
      }
    ]
  });
});

it('sends a notBetween rule with both bounds', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '条件' }), '不介于');
  fireEvent.change(screen.getByRole('textbox', { name: '值' }), { target: { value: '10' } });
  fireEvent.change(screen.getByRole('textbox', { name: '上限' }), { target: { value: '20' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { operator: 'notBetween', value1: '10', value2: '20', fill: '#FFEB3B' }
      }
    ]
  });
});

it('keeps confirm disabled until a two-bound operator has both values', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '值' }), { target: { value: '10' } });
  // greaterThan needs only one value.
  expect(confirm().disabled).toBe(false);
  await selectOption(screen.getByRole('combobox', { name: '条件' }), '介于');
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '上限' }), { target: { value: '20' } });
  expect(confirm().disabled).toBe(false);
});

it('sends a single-bound equal rule without value2', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '条件' }), '等于');
  fireEvent.change(screen.getByRole('textbox', { name: '值' }), { target: { value: '5' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { operator: 'equal', value1: '5', fill: '#FFEB3B' }
      }
    ]
  });
});

it('sends an expression rule with the typed formula', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '规则类型' }), '公式');
  // The value-comparison fields give way to a single formula input.
  expect(screen.queryByRole('textbox', { name: '值' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '公式' }), {
    target: { value: '$B2>100' }
  });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { expression: '$B2>100', fill: '#FFEB3B' }
      }
    ]
  });
});

it('keeps confirm disabled for an expression rule until a formula is typed', async () => {
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(vi.fn())}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '规则类型' }), '公式');
  const confirm = () => screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirm().disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '公式' }), {
    target: { value: 'A1>0' }
  });
  expect(confirm().disabled).toBe(false);
});

it('sends a duplicate rule with no operator or value', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '规则类型' }), '重复值');
  // The value fields disappear for a preset rule, so confirm is enabled at once.
  expect(screen.queryByRole('textbox', { name: '值' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { preset: 'duplicate', fill: '#FFEB3B' }
      }
    ]
  });
});

it('sends a unique rule', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetConditionalFormatDialog
      sheetId="s1"
      range={range}
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  await selectOption(screen.getByRole('combobox', { name: '规则类型' }), '唯一值');
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { preset: 'unique', fill: '#FFEB3B' }
      }
    ]
  });
});
