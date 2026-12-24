import { describe, expect, test } from 'vitest';
import { calculateSheetCells } from '../../packages/office/src/xlsx-calculation.js';

const cell = (cell: string, row: number, column: number, formula = '', rawValue = '1') => ({
  cell,
  row,
  column,
  formula,
  value: rawValue,
  rawValue,
  type: 'n'
});

function calculate(formula: string, source = [cell('A1', 1, 1, '#REF!A1')]) {
  return calculateSheetCells([...source, cell('C1', 1, 3, formula)], ['C1']);
}

function expectNumber(formula: string, value: string) {
  const result = calculate(formula);
  expect(result.get('C1')).toEqual({ value, rawValue: value, type: 'n' });
  expect(result.deferred.size).toBe(0);
}

describe('deleted-sheet reference calculation', () => {
  test.each([
    ['IFERROR(#REF!A1,0)', '0'],
    ['IFERROR(SUM(#REF!$A$1:$A$2),0)', '0'],
    ['IF(FALSE,#REF!A1,7)', '7'],
    ['IFERROR(A1,0)', '0']
  ])('evaluates error handling and selected branches in %s', (formula, expected) => {
    expectNumber(formula, expected);
  });

  test.each(['#REF!A1*2', 'SUM(#REF!A1:A2)', 'A1+1'])(
    'propagates an unhandled error in %s',
    (formula) => {
      const result = calculate(formula);
      expect(result.get('C1')).toEqual({ value: '#REF!', rawValue: '#REF!', type: 'e' });
      expect(result.deferred.size).toBe(0);
    }
  );

  test('preserves quoted strings containing broken-reference text', () => {
    expect(calculate('"x #REF!A1 y"').get('C1')).toEqual({
      value: 'x #REF!A1 y',
      rawValue: 'x #REF!A1 y',
      type: 'str'
    });
  });
});

describe('SUMIF reference errors', () => {
  test.each([
    ['>0', '#REF!', 'e'],
    ['>1', '20', 'n']
  ])('handles matched and excluded errors for %s', (criteria, value, type) => {
    const result = calculate(`SUMIF(A1:A2,"${criteria}",B1:B2)`, [
      cell('A1', 1, 1),
      cell('A2', 2, 1, '', '2'),
      cell('B1', 1, 2, '#REF!A1'),
      cell('B2', 2, 2, '', '20')
    ]);
    expect(result.get('C1')).toEqual({ value, rawValue: value, type });
    expect(result.deferred.size).toBe(0);
  });

  test('preserves wildcard criteria and extends a single-cell sum range', () => {
    const source = [
      cell('A1', 1, 1),
      cell('A2', 2, 1),
      cell('B1', 1, 2, '', '10'),
      cell('B2', 2, 2, '', '20')
    ];
    source[0] = { ...source[0]!, type: 'str', value: 'apple', rawValue: 'apple' };
    source[1] = { ...source[1]!, type: 'str', value: 'apricot', rawValue: 'apricot' };
    expect(calculate('SUMIF(A1:A2,"ap*",B1)', source).get('C1')).toEqual({
      value: '30',
      rawValue: '30',
      type: 'n'
    });
  });
});

describe('COUNT and COUNTA reference errors', () => {
  test.each([
    ['COUNT(A1:A2)', '1'],
    ['COUNTA(A1:A2)', '2'],
    ['COUNT(A1,A2)', '1'],
    ['COUNTA(A1,A2)', '2']
  ])('uses counting semantics for %s', (formula, value) => {
    const result = calculate(formula, [cell('A1', 1, 1, '#REF!A1'), cell('A2', 2, 1, '', '2')]);
    expect(result.get('C1')).toEqual({ value, rawValue: value, type: 'n' });
    expect(result.deferred.size).toBe(0);
  });

  test('COUNTA distinguishes absent cells from formula-produced empty strings', () => {
    const source = [cell('A1', 1, 1, '""'), cell('A3', 3, 1, '', '')];
    expect(calculate('COUNTA(A1:A4)', source).get('C1')).toEqual({
      value: '1',
      rawValue: '1',
      type: 'n'
    });
    expectNumber('COUNTA("")', '1');
  });
});

describe('IFS branch selection', () => {
  test.each([
    ['IFS(TRUE,7,FALSE,A1)', '7'],
    ['IFS(FALSE,A1,TRUE,7)', '7'],
    ['IFS(TRUE,7,A1,8)', '7'],
    ['IFS(FALSE,#REF!A1,TRUE,7)', '7']
  ])('ignores errors outside the selected branch in %s', (formula, value) => {
    expectNumber(formula, value);
  });

  test.each(['IFS(A1,7,TRUE,8)', 'IFS(TRUE,A1,FALSE,7)'])(
    'propagates an evaluated error in %s',
    (formula) => {
      const result = calculate(formula);
      expect(result.get('C1')).toEqual({ value: '#REF!', rawValue: '#REF!', type: 'e' });
      expect(result.deferred.size).toBe(0);
    }
  );

  test.each(['IFS(FALSE,7)', 'IFS(TRUE)'])('does not fabricate a result for %s', (formula) => {
    const result = calculate(formula);
    expect(result.has('C1')).toBe(false);
    expect(result.deferred.has('C1')).toBe(true);
  });
});
