import { expect, it, vi } from 'vitest';
import { officeSheetFreezeItems, officeSheetViewItems } from './officeSheetMenus';

type Item = { label?: unknown; disabled?: boolean; onClick?: () => void };

function labels(items: unknown): string[] {
  return ((items ?? []) as Item[]).map((item) => String(item.label));
}

it('keeps freeze entries disabled when no command runner is supplied', () => {
  const items = officeSheetFreezeItems('C4') as Item[];
  expect(items).toHaveLength(4);
  expect(items.every((item) => item.disabled === true)).toBe(true);
  expect(items.every((item) => item.onClick === undefined)).toBe(true);
  expect(labels(items)).toEqual(['冻结首行', '冻结首列', '冻结至第4行C列', '取消冻结']);
});

it('runs real freezePanes commands when a runner is supplied', () => {
  const freeze = vi.fn();
  const items = officeSheetFreezeItems('C4', freeze, false) as Item[];
  items[0]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(1, 0);
  items[1]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(0, 1);
  items[2]!.onClick!();
  // Excel freezes the rows above and the columns left of C4 (rows 1–3, A–B);
  // C4 itself stays the first scrollable cell.
  expect(freeze).toHaveBeenLastCalledWith(3, 2);
  items[3]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(0, 0);
});

it('disables every freeze entry when the sheet is not editable', () => {
  const freeze = vi.fn();
  const items = officeSheetFreezeItems('C4', freeze, true) as Item[];
  expect(items.every((item) => item.disabled === true)).toBe(true);
});

it('threads the freeze runner through the view submenu', () => {
  const freeze = vi.fn();
  const view = officeSheetViewItems('B2', freeze, false) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const freezeGroup = view.find((item) => item.key === 'view-freeze')!;
  freezeGroup.children![0]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(1, 0);
});

it('runs a real setColumnWidth command from the column-width presets', () => {
  const width = vi.fn();
  const view = officeSheetViewItems('B2', vi.fn(), false, undefined, true, width, false) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const sizeGroup = view.find((item) => item.key === 'view-size')!;
  // children[0] is the row-height preset submenu, [1] the column-width preset.
  const column = sizeGroup.children![1] as unknown as { disabled?: boolean; children?: Item[] };
  expect(column.disabled).toBe(false);
  column.children![1]!.onClick!();
  expect(width).toHaveBeenLastCalledWith(12);
});

it('keeps column-width presets disabled without a runner', () => {
  const view = officeSheetViewItems('B2') as Array<{ key?: string; children?: Item[] }>;
  const sizeGroup = view.find((item) => item.key === 'view-size')!;
  const column = sizeGroup.children![1] as unknown as { disabled?: boolean; onClick?: () => void };
  expect(column.disabled).toBe(true);
  expect(column.onClick).toBeUndefined();
});
