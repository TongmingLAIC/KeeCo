export interface DataTable {
  key: string;
  name: string;
  format: 'json' | 'xlsx';
  columns: string[];
  rows: Record<string, string>[];
  rowLocators: string[];
  cellTypes: Record<string, string>[];
}
const invalidColumn = (name: string) =>
  !name || ['__proto__', 'prototype', 'constructor'].includes(name);
import { sheetsSchema } from '../../libraries/workspace/extraction.js';
export { dataSheetSnapshot } from '../../libraries/workspace/extraction.js';
export function parseDataTables(name: string, text: string): DataTable[] {
  if (/\.xlsx$/i.test(name)) {
    const payload = sheetsSchema.parse(JSON.parse(text));
    return payload.sheets
      .map((sheet) => {
        const grouped = new Map<number, Map<string, (typeof sheet.cells)[number]>>();
        for (const cell of sheet.cells) {
          if (cell.formula && cell.calculation !== 'calculated')
            throw new Error('data_table_formula_unresolved');
          const match = /^([A-Z]+)([0-9]+)$/.exec(cell.cell)!;
          const row = grouped.get(Number(match[2])) ?? new Map();
          row.set(match[1]!, cell);
          grouped.set(Number(match[2]), row);
        }
        const numbers = [...grouped.keys()].sort((a, b) => a - b);
        const header = grouped.get(numbers[0] ?? -1) ?? new Map();
        const letters = [...new Set([...grouped.values()].flatMap((row) => [...row.keys()]))].sort(
          (a, b) => a.length - b.length || a.localeCompare(b)
        );
        const columns = letters.map((letter) => header.get(letter)?.value ?? '');
        if (
          columns.some(invalidColumn) ||
          new Set(columns).size !== columns.length ||
          columns.length > 200 ||
          numbers.length > 20001
        )
          throw new Error('data_table_headers_invalid');
        const rows = numbers
          .slice(1)
          .map((number) =>
            Object.fromEntries(
              letters.map((letter, i) => [
                columns[i]!,
                grouped.get(number)!.get(letter)?.value ?? ''
              ])
            )
          );
        return {
          key: sheet.key,
          name: sheet.name,
          format: 'xlsx' as const,
          columns,
          rows,
          rowLocators: numbers
            .slice(1)
            .map((row) => `xlsx:sheet:${JSON.stringify(sheet.name)}:row:${row}`),
          cellTypes: numbers
            .slice(1)
            .map((number) =>
              Object.fromEntries(
                letters.map((letter, i) => [
                  columns[i]!,
                  grouped.get(number)!.get(letter)?.type ?? 'blank'
                ])
              )
            )
        };
      })
      .filter((sheet) => sheet.columns.length);
  }
  if (!/\.(json|jsonl|ndjson)$/i.test(name)) return [];
  // ES2025 reviver source preserves exact integer and decimal spelling, including values beyond Number precision.
  const numeric = new WeakMap<object, Map<string, string>>();
  const parse = (input: string) =>
    JSON.parse(input, function (key: string, value: unknown, context?: { source?: string }) {
      if (typeof value === 'number') {
        if (!context?.source) throw new Error('data_exact_json_parser_required');
        const cells = numeric.get(this) ?? new Map<string, string>();
        cells.set(key, context.source);
        numeric.set(this, cells);
      }
      return value;
    });
  const root: unknown = /\.(jsonl|ndjson)$/i.test(name)
    ? text
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map(parse)
    : parse(text);
  const objectGroups =
    root && !Array.isArray(root) && typeof root === 'object'
      ? Object.entries(root).filter((item): item is [string, unknown[]] => Array.isArray(item[1]))
      : [];
  const single = root && !Array.isArray(root) && typeof root === 'object' && !objectGroups.length;
  const groups: [string, unknown[]][] = Array.isArray(root)
    ? [['records', root]]
    : single
      ? [['record', [root]]]
      : objectGroups;
  const exactJson = (value: unknown): string => {
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    const entries = Object.entries(value).map(([key, item]) => [
      key,
      numeric.get(value)?.get(key) ?? exactJson(item)
    ]);
    return Array.isArray(value)
      ? `[${entries.map((entry) => entry[1]).join(',')}]`
      : `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${item}`).join(',')}}`;
  };
  if (!groups.length || groups.length > 100) throw new Error('data_json_records_required');
  return groups.map(([key, records]) => {
    if (
      records.length > 20000 ||
      records.some((r) => !r || typeof r !== 'object' || Array.isArray(r))
    )
      throw new Error('data_json_records_invalid');
    const columns = [...new Set(records.flatMap((r) => Object.keys(r as object)))];
    if (!columns.length || columns.length > 200 || columns.some(invalidColumn))
      throw new Error('data_columns_invalid');
    const cellTypes: Record<string, string>[] = [];
    const rows = records.map((record) => {
      const object = record as Record<string, unknown>;
      cellTypes.push(
        Object.fromEntries(
          columns.map((column) => [
            column,
            !Object.hasOwn(object, column)
              ? 'missing'
              : object[column] === null
                ? 'null'
                : Array.isArray(object[column])
                  ? 'array'
                  : typeof object[column]
          ])
        )
      );
      return Object.fromEntries(
        columns.map((column) => {
          const value = object[column];
          return [
            column,
            numeric.get(object)?.get(column) ??
              (value && typeof value === 'object'
                ? exactJson(value)
                : value == null
                  ? ''
                  : String(value))
          ];
        })
      );
    });
    return {
      key,
      name: key,
      format: 'json' as const,
      columns,
      rows,
      cellTypes,
      rowLocators: records.map((_, index) =>
        /\.(jsonl|ndjson)$/i.test(name)
          ? `jsonl:record:${index + 1}`
          : single
            ? 'json:pointer:'
            : Array.isArray(root)
              ? `json:pointer:/${index}`
              : `json:pointer:/${key.replaceAll('~', '~0').replaceAll('/', '~1')}/${index}`
      )
    };
  });
}
