import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetFunctionDialog, sheetFunctionDraft } from './OfficeSheetFunctionDialog';
import {
  SHEET_FUNCTION_CATEGORIES,
  sheetFunctionIndex,
  type SheetFunction
} from './officeSheetFunctionCatalog';

afterEach(cleanup);

it('opens a draft that finishes the arguments for an argument-taking function', () => {
  const sum: SheetFunction = { name: 'SUM', label: '求和', signature: 'number1, …' };
  expect(sheetFunctionDraft(sum)).toBe('=SUM(');
});

it('closes the call at once for a no-argument function', () => {
  const today: SheetFunction = { name: 'TODAY', label: '今天', signature: '' };
  expect(sheetFunctionDraft(today)).toBe('=TODAY()');
});

it('lists every function across the categories', () => {
  const names = sheetFunctionIndex().map((fn) => fn.name);
  expect(names).toContain('SUM');
  expect(names).toContain('VLOOKUP');
  expect(names).toContain('TODAY');
  // Every category contributes at least one function.
  for (const category of SHEET_FUNCTION_CATEGORIES)
    expect(category.functions.length).toBeGreaterThan(0);
});

it('filters by function name and by Chinese label', () => {
  const onPick = vi.fn();
  render(<OfficeSheetFunctionDialog onPick={onPick} onClose={vi.fn()} />);
  const search = screen.getByRole('textbox', { name: '搜索函数' });
  fireEvent.change(search, { target: { value: 'vlookup' } });
  expect(screen.getByText('VLOOKUP')).toBeTruthy();
  expect(screen.queryByText('SUM')).toBeNull();
  fireEvent.change(search, { target: { value: '求和' } });
  expect(screen.getByText('SUM')).toBeTruthy();
});

it('picks a function and hands back its draft', () => {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<OfficeSheetFunctionDialog onPick={onPick} onClose={onClose} />);
  fireEvent.change(screen.getByRole('textbox', { name: '搜索函数' }), {
    target: { value: 'SUMIFS' }
  });
  fireEvent.click(screen.getByText('SUMIFS'));
  expect(onPick).toHaveBeenCalledWith('=SUMIFS(');
  expect(onClose).toHaveBeenCalled();
});

it('shows an empty state for a query that matches nothing', () => {
  render(<OfficeSheetFunctionDialog onPick={vi.fn()} onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: '搜索函数' }), {
    target: { value: 'zzzzz' }
  });
  expect(screen.getByText('没有匹配的函数')).toBeTruthy();
});
