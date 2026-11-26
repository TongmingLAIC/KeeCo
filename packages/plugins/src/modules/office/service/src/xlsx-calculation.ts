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
  type: 'n' | 'str' | 'b';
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
function conditional(
  parser: ParserContext,
  test: unknown,
  whenTrue: unknown,
  whenFalse: unknown
): unknown {
  const condition =
    test !== null && typeof test === 'object' && 'ref' in test
      ? parser.utils.extractRefValue(test).val
      : test;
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
    const formula = cell.formula.replace(/^=/, '');
    const syntax = formula.replace(/"(?:[^"]|"")*"/g, '""');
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
          MIN: (...parameters) => extreme('min', parameters),
          MAX: (...parameters) => extreme('max', parameters),
          IF: conditional
        },
        onVariable: unavailable,
        onCell: ({ row, col }) => evaluate(row, col),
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
          const values: Scalar[][] = [];
          for (let row = from.row; row <= to.row; row++) {
            const line: Scalar[] = [];
            for (let col = from.col; col <= to.col; col++) line.push(evaluate(row, col));
            values.push(line);
          }
          return values;
        }
      }));
      const beforeReads = unavailableReads;
      const result = parser.parse(formula, { row, col: column, sheet: 'current' });
      if (unavailableReads !== beforeReads) return unavailable();
      let output: CalculatedCell;
      if (typeof result === 'number' && Number.isFinite(result)) {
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
    } catch {
      calculated.deferred.set(cell.cell, reason);
    }
  }
  return calculated;
}

/** SSF reads only its ASCII alphabet outside quotes and brackets. Excel also takes
 * other characters there as literal text, as in `¥#,##0.00` or `yyyy年m月d日`. */
function quoteLiteralText(format: string): string {
  let output = '';
  let literal = '';
  let quote = false;
  let bracket = false;
  for (const character of format) {
    if (quote || bracket || character.charCodeAt(0) < 0x80) {
      if (literal) {
        output += `"${literal}"`;
        literal = '';
      }
      output += character;
      if (bracket) bracket = character !== ']';
      else if (quote) quote = character !== '"';
      else if (character === '[') bracket = true;
      else if (character === '"') quote = true;
    } else literal += character;
  }
  return literal ? `${output}"${literal}"` : output;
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
