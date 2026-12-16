import { expect, it } from 'vitest';
import {
  xlsxCellPosition,
  xlsxRangeBounds,
  xlsxScopeContainsCell
} from '../packages/plugins/src/modules/office/service/src/review-scope.js';

it('accepts a lowercase spreadsheet cell the same way the sheet window does', () => {
  expect(xlsxCellPosition('a1')).toEqual({ row: 1, column: 1 });
  expect(xlsxCellPosition('xfd1048576')).toEqual({ row: 1_048_576, column: 16_384 });
});

it('accepts a lowercase range', () => {
  expect(xlsxRangeBounds('a1:b2')).toEqual({ top: 1, left: 1, bottom: 2, right: 2 });
});

it('still rejects a column past the sheet', () => {
  expect(xlsxCellPosition('XFE1')).toBeNull();
});

it('matches a cell grant and request across case and surrounding whitespace', () => {
  const scope = { format: 'xlsx', documentId: 'd', version: 1, digest: 'x', cell: ' a1 ' } as const;
  expect(xlsxScopeContainsCell(scope, 's1', 'A1')).toBe(true);
  expect(xlsxScopeContainsCell({ ...scope, cell: 'A1' }, 's1', ' a1 ')).toBe(true);
});
