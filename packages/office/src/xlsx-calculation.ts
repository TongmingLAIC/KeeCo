import { documentByteBudget } from '@keeco/document/portable';
import FormulaParser, { type ParserContext } from 'fast-formula-parser';
import { officePlatform } from './platform.js';

interface InputCell {
  cell: string;
  row: number;
  column: number;
  value: string;
  rawValue: string;
  type: string;
  formula: string;
}
export interface CalculatedCell {
  value: string;
  rawValue: string;
  type: 'n' | 'str' | 'b' | 'e';
}
type Scalar = number | string | boolean | null;

// Deterministic, bounded functions only. External/named references, volatile
// functions and array results remain deferred; cached file values are not proof
// of a calculation. This adapter lives with the Office plugin, never in the UI.
const functions = new Set([
  'SUM',
  'AVERAGE',
  'MIN',
  'MAX',
  'COUNT',
  'COUNTA',
  'IF',
  'IFS',
  'IFERROR',
  'AND',
  'OR',
  'NOT',
  'TRUE',
  'FALSE',
  'ABS',
  'ROUND',
  'ROUNDUP',
  'ROUNDDOWN',
  'INT',
  'MOD',
  'POWER',
  'SQRT',
  'SUMIF',
  'COUNTIF'
]);

// fast-formula-parser 1.0.19 leaves MIN/MAX unimplemented. Reuse its
// aggregate coercion rules so literals and referenced text behave like AVERAGE.
function extreme(mode: 'min' | 'max', parameters: unknown[]): number {
  let result: number | undefined;
  FormulaParser.FormulaHelpers.flattenParams(
    parameters,
    FormulaParser.Types.NUMBER,
    true,
    (value) => {
      if (typeof value !== 'number') return;
      result =
        result === undefined
          ? value
          : mode === 'min'
            ? Math.min(result, value)
            : Math.max(result, value);
    }
  );
  return result ?? 0;
}

// fast-formula-parser hands IF its arguments unresolved, so a bare cell
// reference reaches the condition as an object and is always true. Resolve the
// condition here and hand the library IF a boolean; both branches stay with the
// library so ranges and omitted branches keep their behaviour.
const libraryIf = new FormulaParser({
  onVariable: () => {
    throw new Error('A condition never reads a named range.');
  },
  onCell: () => 0,
  onRange: () => [[0]]
}).functions.IF as
  | ((parser: ParserContext, test: boolean, whenTrue: unknown, whenFalse: unknown) => unknown)
  | undefined;

// The deleted-sheet reference error. A rewritten #REF! is a definite error,
// not an unknown: the cell shows it and dependents inherit it like Excel.
const REFERENCE_ERROR = FormulaParser.FormulaError.REF;
const REFERENCE_ERROR_CELL: CalculatedCell = { value: '#REF!', rawValue: '#REF!', type: 'e' };

/** A #REF! value travels through cell references and range arrays. The
 * library's aggregates silently skip what they cannot coerce, so a wrapped
 * aggregate carries the error instead of reading the cell as 0. */
function carriesReferenceError(value: unknown, depth = 0): boolean {
  if (value === REFERENCE_ERROR) return true;
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => carriesReferenceError(item, depth + 1));
  const nested = (value as { value?: unknown }).value;
  return nested !== undefined && carriesReferenceError(nested, depth + 1);
}

const carriesError = (...parameters: never[]): boolean =>
  parameters.some((parameter) => carriesReferenceError(parameter));

const libraryTable = new FormulaParser({
  onVariable: () => {
    throw new Error('The wrapper never reads a named range.');
  },
  onCell: () => 0,
  onRange: () => [[0]]
}).functions as Record<string, ((...parameters: never[]) => unknown) | undefined>;

/** Wrap an aggregate so a #REF! member is carried, not skipped. */
const carrying =
  (name: string): ((...parameters: never[]) => unknown) =>
  (...parameters: never[]) =>
    carriesError(...parameters) ? REFERENCE_ERROR : libraryTable[name]?.(...parameters);

// COUNTA needs the original references to distinguish an absent cell from a
// formula that returned ""; ordinary expression reads keep treating blanks as "".
function countNonEmpty(
  parser: ParserContext,
  parameters: unknown[],
  isBlank: (row: number, column: number) => boolean
): number {
  let total = 0;
  for (const parameter of parameters) {
    const ref = (
      parameter as {
        ref?: {
          row?: number;
          col?: number;
          from?: { row: number; col: number };
          to?: { row: number; col: number };
        };
      } | null
    )?.ref;
    const value = parser.utils.extractRefValue(parameter).val;
    if (ref?.from && ref.to && Array.isArray(value)) {
      for (const [row, line] of value.entries()) {
        for (const [column] of (line as unknown[]).entries()) {
          if (!isBlank(ref.from.row + row, ref.from.col + column)) total++;
        }
      }
    } else if (ref?.row !== undefined && ref.col !== undefined) {
      if (!isBlank(ref.row, ref.col)) total++;
    } else if (parameter !== null && value !== null && value !== undefined) {
      total += Array.isArray(value) ? value.flat().length : 1;
    }
  }
  return total;
}

// SUMIF receives unresolved references and its parser context. Resolve through
// the library to preserve range extension and criteria coercion, then inspect
// only matching sum cells: an error in an excluded cell must not poison a sum.
function sumIf(
  parser: ParserContext,
  range: unknown,
  criteria: unknown,
  sumRange: unknown
): unknown {
  const [matches, values] = FormulaParser.FormulaHelpers.retrieveRanges(parser, range, sumRange);
  const criterion = FormulaParser.FormulaHelpers.retrieveArg(parser, criteria);
  if (carriesReferenceError(criterion)) return REFERENCE_ERROR;
  const countIf = libraryTable.COUNTIF as unknown as (
    range: { value: unknown[][]; isArray: boolean },
    criteria: unknown
  ) => number;
  let sum = 0;
  for (const [rowIndex, row] of matches!.entries()) {
    for (const [columnIndex, value] of row.entries()) {
      if (!countIf({ value: [[value]], isArray: true }, criterion)) continue;
      const member = values![rowIndex]?.[columnIndex];
      if (member === REFERENCE_ERROR) return REFERENCE_ERROR;
      if (typeof member === 'number') sum += member;
    }
  }
  return sum;
}

// IFS selects the first true condition. Later errors and values paired with
// false conditions do not affect that selection.
function conditionals(...parameters: unknown[]): unknown {
  if (parameters.length === 0 || parameters.length % 2 !== 0) return FormulaParser.FormulaError.NA;
  for (let index = 0; index < parameters.length; index += 2) {
    const condition = FormulaParser.FormulaHelpers.accept(
      parameters[index],
      FormulaParser.Types.BOOLEAN
    );
    if (condition) return FormulaParser.FormulaHelpers.accept(parameters[index + 1]);
  }
  return FormulaParser.FormulaError.NA;
}

function conditional(
  parser: ParserContext,
  test: unknown,
  whenTrue: unknown,
  whenFalse: unknown
): unknown {
  // An error condition is itself the answer, exactly like Excel.
  if (test === REFERENCE_ERROR) return REFERENCE_ERROR;
  const condition =
    test !== null && typeof test === 'object' && 'ref' in test
      ? parser.utils.extractRefValue(test).val
      : test;
  if (condition === REFERENCE_ERROR) return REFERENCE_ERROR;
  // Excel: a number is true unless it is 0, blank is false, text is #VALUE!.
  const truth =
    typeof condition === 'number'
      ? condition !== 0
      : typeof condition === 'boolean'
        ? condition
        : condition == null || condition === ''
          ? false
          : undefined;
  // Text and ranges are not a single condition, so the cell stays deferred.
  if (truth === undefined) throw FormulaParser.FormulaError.VALUE;
  // A missing library IF makes the parser report the cell as not implemented.
  return libraryIf?.(parser, truth, whenTrue, whenFalse);
}

export function calculateSheetCells(source: InputCell[], requested: string[]) {
  const cells = new Map(source.map((cell) => [`${cell.row}:${cell.column}`, cell]));
  const byAddress = new Map(source.map((cell) => [cell.cell, cell]));
  const calculated = Object.assign(new Map<string, CalculatedCell>(), {
    deferred: new Map<string, string>()
  });
  const now = officePlatform().now;
  const deadline = now() + 5_000;
  const allocationBudget = documentByteBudget();
  let allocated = source.length * 128;
  let reason = '公式包含当前计算引擎不支持的引用、函数或结果类型。';
  const active = new Set<string>();
  const failed = new Set<string>();
  const parsers: FormulaParser[] = [];
  let unavailableReads = 0;
  const unavailable = (): never => {
    unavailableReads++;
    throw new Error('Calculation is deferred.');
  };
  const scalar = (value: CalculatedCell): Scalar =>
    value.type === 'n'
      ? Number(value.rawValue)
      : value.type === 'b'
        ? value.rawValue === '1'
        : value.type === 'e'
          ? // Errors cross the parser boundary as values, not throws: the
            // library wraps thrown callbacks into #ERROR!, but returns
            // FormulaError values so operators propagate them like Excel.
            (REFERENCE_ERROR as unknown as Scalar)
          : value.value;
  const evaluate = (row: number, column: number): Scalar => {
    if (now() > deadline) {
      reason = '本次公式计算已用完 5 秒计算时间；公式已保留，结果尚未计算。';
      return unavailable();
    }
    if (row < 1 || row > 1048576 || column < 1 || column > 16384) return unavailable();
    const cell = cells.get(`${row}:${column}`);
    if (!cell) return '';
    if (!cell.formula) {
      if (cell.type === 'n') {
        if (cell.rawValue === '') return '';
        const number = Number(cell.rawValue);
        return Number.isFinite(number) ? number : unavailable();
      }
      if (cell.type === 'b') return cell.rawValue === '1';
      if (['s', 'str', 'inlineStr'].includes(cell.type)) return cell.value;
      return unavailable();
    }
    const known = calculated.get(cell.cell);
    if (known) return scalar(known);
    if (active.has(cell.cell)) {
      reason = '公式存在循环依赖。';
      return unavailable();
    }
    if (failed.has(cell.cell)) return unavailable();
    // The library accepts a #REF! error operand, but not the address suffix
    // retained by Excel after deleting a sheet. Normalize only that operand;
    // quoted text and sheet names must keep their original contents.
    const formula = cell.formula
      .replace(/^=/, '')
      .replace(
        /"(?:[^"]|"")*"|'(?:[^']|'')*'|#REF!(?:\$?[A-Za-z]{1,3}\$?[1-9]\d*(?::(?:#REF!)?\$?[A-Za-z]{1,3}\$?[1-9]\d*)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[1-9]\d*:\$?[1-9]\d*)?/g,
        (token) => (token.startsWith('#REF!') ? '#REF!' : token)
      );
    const syntax = formula.replace(/"(?:[^"]|"")*"/g, '""').replaceAll('#REF!', '');
    if (
      ['!', '[', ']', '{', '}'].some((symbol) => syntax.includes(symbol)) ||
      [...syntax.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)].some(
        (match) => !functions.has(match[1]!.toUpperCase())
      )
    )
      return unavailable();
    const depth = active.size;
    active.add(cell.cell);
    try {
      // Nested dependencies use a separate parser; parser state is mutable.
      const parser = (parsers[depth] ??= new FormulaParser({
        functions: {
          MIN: (...parameters) =>
            carriesError(...parameters) ? REFERENCE_ERROR : extreme('min', parameters),
          MAX: (...parameters) =>
            carriesError(...parameters) ? REFERENCE_ERROR : extreme('max', parameters),
          IF: conditional,
          AND: carrying('AND'),
          OR: carrying('OR'),
          IFS: conditionals,
          SUM: carrying('SUM'),
          AVERAGE: carrying('AVERAGE'),
          COUNTA: (context: ParserContext, ...parameters: unknown[]) =>
            countNonEmpty(context, parameters, (row, column) => {
              const cell = cells.get(`${row}:${column}`);
              return !cell || (!cell.formula && cell.rawValue === '' && cell.type === 'n');
            }),
          SUMIF: sumIf,
          COUNTIF: carrying('COUNTIF')
        },
        onVariable: unavailable,
        onCell: ({ row, col }) => {
          try {
            return evaluate(row, col);
          } catch (error) {
            // A thrown callback would be wrapped into #ERROR! by the parser;
            // handed back as a value, operators and wrapped aggregates
            // propagate the real error.
            if (error === REFERENCE_ERROR) return error;
            throw error;
          }
        },
        onRange: ({ from, to }) => {
          const count = (to.row - from.row + 1) * (to.col - from.col + 1);
          if (
            !Number.isSafeInteger(count) ||
            count < 1 ||
            allocated + count * 16 > allocationBudget
          ) {
            reason = `公式范围需要 ${count * 16} 字节计算空间，超过本次剩余内存预算 ${Math.max(0, allocationBudget - allocated)} 字节。`;
            return unavailable();
          }
          allocated += count * 16;
          const read = (row: number, col: number): Scalar => {
            try {
              // A calculated #REF! cell reaches here as the error value; the
              // wrapped aggregates above carry it to the dependent like Excel.
              return evaluate(row, col);
            } catch (error) {
              if (error === REFERENCE_ERROR) return REFERENCE_ERROR as unknown as Scalar;
              throw error;
            }
          };
          const values: Scalar[][] = [];
          for (let row = from.row; row <= to.row; row++) {
            const line: Scalar[] = [];
            for (let col = from.col; col <= to.col; col++) line.push(read(row, col));
            values.push(line);
          }
          return values;
        }
      }));
      // Like IF and SUMIF, COUNTA must receive references before retrieval.
      if (!parser.funsNeedContextAndNoDataRetrieve.includes('COUNTA'))
        parser.funsNeedContextAndNoDataRetrieve.push('COUNTA');
      const beforeReads = unavailableReads;
      const result = parser.parse(formula, { row, col: column, sheet: 'current' });
      if (unavailableReads !== beforeReads) return unavailable();
      let output: CalculatedCell;
      if (result === REFERENCE_ERROR) {
        output = REFERENCE_ERROR_CELL;
      } else if (typeof result === 'number' && Number.isFinite(result)) {
        const value = String(Number(result.toPrecision(15)));
        output = { value, rawValue: value, type: 'n' };
      } else if (typeof result === 'string') {
        output = { value: result, rawValue: result, type: 'str' };
      } else if (typeof result === 'boolean') {
        output = { value: result ? 'TRUE' : 'FALSE', rawValue: result ? '1' : '0', type: 'b' };
      } else return unavailable();
      calculated.set(cell.cell, output);
      return scalar(output);
    } catch (error) {
      if (error === REFERENCE_ERROR) {
        // The formula's own reference text hit a broken reference; the cell is
        // already recorded as the #REF! error, so no deferred entry.
        return unavailable();
      }
      if (error instanceof RangeError)
        reason = '公式依赖或表达式嵌套超过当前计算引擎的调用栈容量。';
      calculated.deferred.set(cell.cell, reason);
      failed.add(cell.cell);
      return unavailable();
    } finally {
      active.delete(cell.cell);
    }
  };
  for (const address of requested) {
    const cell = byAddress.get(address);
    if (!cell?.formula) continue;
    reason = '公式包含当前计算引擎不支持的引用、函数或结果类型。';
    try {
      evaluate(cell.row, cell.column);
    } catch (error) {
      if (error !== REFERENCE_ERROR) calculated.deferred.set(cell.cell, reason);
    }
  }
  return calculated;
}

/** The number a typed date or percentage stands for in a cell formatted to show one, as
 * spreadsheets store it. Any other text is returned unchanged. */
export function typedSheetValue(
  format: string | number | undefined,
  value: string,
  date1904 = false
): string | number {
  const code = typeof format === 'number' ? FormulaParser.SSF.get_table()[format] : format;
  if (!code) return value;
  const percent = /^([+-]?\d{1,12}(?:\.\d+)?)[%％]$/.exec(value.trim());
  if (percent && code.includes('%')) return Number(`${percent[1]}e-2`);
  const date = /^(\d{4})(?:[-/.](\d{1,2})[-/.](\d{1,2})|年(\d{1,2})月(\d{1,2})日)$/.exec(
    value.trim()
  );
  if (!date || !FormulaParser.SSF.is_date(quoteLiteralText(code))) return value;
  const month = Number(date[2] ?? date[4]);
  const day = Number(date[3] ?? date[5]);
  const time = Date.UTC(Number(date[1]), month - 1, day);
  const parsed = new Date(time);
  if (parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return value;
  const serial = time / 86_400_000 + 25_569 - (date1904 ? 1_462 : 0);
  // The 1900 date system counts a 29 February 1900 that never was.
  return serial < (date1904 ? 0 : 61) ? value : serial;
}

/** SSF reads only its ASCII alphabet outside quotes and brackets. Excel also takes
 * other characters there as literal text, as in `¥#,##0.00` or `yyyy年m月d日`. */
function quoteLiteralText(format: string): string {
  let output = '';
  let literal = '';
  let quote = false;
  let bracket = false;
  let escape: '\\' | '_' | undefined;
  for (const character of format) {
    if (escape) {
      if (character.length === 1) output += escape + character;
      else output += escape === '\\' ? `"${character}"` : '_ ';
      escape = undefined;
      continue;
    }
    if (quote || bracket || character.charCodeAt(0) < 0x80) {
      if (literal) {
        output += `"${literal}"`;
        literal = '';
      }
      if (!quote && !bracket && (character === '\\' || character === '_')) {
        escape = character;
        continue;
      }
      output += character;
      if (bracket) bracket = character !== ']';
      else if (quote) quote = character !== '"';
      else if (character === '[') bracket = true;
      else if (character === '"') quote = true;
    } else literal += character;
  }
  if (literal) output += `"${literal}"`;
  return output + (escape ?? '');
}

export function displaySheetValue(
  format: string | number | undefined,
  value: string,
  date1904 = false
) {
  if (format === undefined || format === 'General' || value.trim() === '') return value;
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  if (format === '#,##0.##') {
    return new Intl.NumberFormat('en-US', { useGrouping: true, maximumFractionDigits: 2 }).format(
      number
    );
  }
  try {
    return FormulaParser.SSF.format(
      typeof format === 'string' ? quoteLiteralText(format) : format,
      number,
      { date1904 }
    );
  } catch {
    return value;
  }
}
