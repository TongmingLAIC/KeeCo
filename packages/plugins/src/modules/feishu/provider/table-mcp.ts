import { ConnectorInvokeError } from '@keeco/connections';
import { z } from 'zod';
import type { CatalogOperation } from '../catalog/operations.generated.js';
import { token } from './domain-protocol.js';
import { sheetInput, sheetRectangle } from './domain-writers.js';
import { localTool } from './catalog-request.js';
import type { OfficeLookup, OfficeRequest } from './office-mcp.js';

export const tablePath = z.strictObject({
  app_token: token.describe('多维表格标识。'),
  table_id: token.max(50)
});
export function recordsPath(path: z.output<typeof tablePath>) {
  return 'bitable/v1/apps/' + path.app_token + '/tables/' + path.table_id + '/records';
}
export const fieldName = z
  .string()
  .min(1)
  .max(200)
  .regex(/\S/)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key));
export const recordFields = z
  .record(
    fieldName,
    z.union([
      z.string().max(10000),
      z.number(),
      z.boolean(),
      z.array(z.string().min(1).max(500).regex(/\S/)).min(1).max(100)
    ])
  )
  .refine((input) => Object.keys(input).length > 0 && Object.keys(input).length <= 100)
  .describe('按列名提供要写入的文本、数字、复选框或多选值，至少一个字段。');
const updated = z.object({
  spreadsheetToken: token,
  updatedRange: z.string().max(150),
  updatedRows: z.int().positive(),
  updatedColumns: z.int().positive(),
  updatedCells: z.int().positive(),
  revision: z.int().nonnegative()
});

const writePath = '/open-apis/sheets/v2/spreadsheets/{spreadsheet_token}/values';
const writeSpec = {
  service: 'sheets',
  method: 'PUT',
  path: writePath,
  risk: 'high-risk-write',
  scopes: [['sheets:spreadsheet']]
} as const satisfies Omit<CatalogOperation, 'inputSchema' | 'name' | 'title'>;

async function writeSheet(
  {
    spreadsheetToken,
    sheetId,
    range,
    values
  }: Omit<z.output<typeof sheetInput>, 'values'> & { values: unknown[][] },
  get: OfficeLookup,
  append = false,
  references: ReturnType<typeof sheetRectangle>[] = []
): Promise<OfficeRequest> {
  const { rows, columns, first, last } = sheetRectangle(range);
  const selected = sheetId + '!' + range;
  // Sheets has no conditional write. Use live grid dimensions, never caller-supplied bounds.
  const value = await get('sheets/v3/spreadsheets/' + spreadsheetToken + '/sheets/' + sheetId);
  const grid = z
    .object({
      sheet: z.object({
        sheet_id: z.literal(sheetId),
        resource_type: z.literal('sheet'),
        grid_properties: z.object({
          row_count: z.int().min(Math.max(last.row, ...references.map((r) => r.last.row))),
          column_count: z.int().min(Math.max(last.column, ...references.map((r) => r.last.column)))
        })
      })
    })
    .safeParse(value);
  if (!grid.success)
    throw new ConnectorInvokeError(
      'feishu_write_range_denied',
      '工作表或范围无效，请重新读取工作表并确认写入区域。'
    );
  return {
    method: append ? 'POST' : 'PUT',
    path: 'sheets/v2/spreadsheets/' + spreadsheetToken + (append ? '/values_append' : '/values'),
    ...(append ? { params: { insertDataOption: 'INSERT_ROWS' } } : {}),
    data: { valueRange: { range: selected, values } },
    read(value) {
      const receipt = append
        ? z.object({ spreadsheetToken: z.literal(spreadsheetToken), updates: updated }).parse(value)
            .updates
        : updated.parse(value);
      const actual = receipt.updatedRange.split('!');
      const cells = sheetInput.shape.range.parse(actual[1]);
      const target = sheetRectangle(cells);
      if (
        actual.length !== 2 ||
        actual[0] !== sheetId ||
        receipt.spreadsheetToken !== spreadsheetToken ||
        (!append && receipt.updatedRange !== selected) ||
        target.first.column !== first.column ||
        target.first.row < first.row ||
        target.rows !== rows ||
        target.columns !== columns ||
        receipt.updatedRows !== rows ||
        receipt.updatedColumns !== columns ||
        receipt.updatedCells !== rows * columns
      )
        throw new Error('Unconfirmed Feishu sheet write');
      return receipt;
    }
  };
}

const formula = z.strictObject({
  spreadsheetToken: sheetInput.shape.spreadsheetToken,
  sheetId: sheetInput.shape.sheetId,
  cell: z
    .string()
    .regex(/^[A-Z]{1,5}[1-9]\d{0,6}$/)
    .describe('写入公式的单个单元格，如 C2。'),
  formula: z.string().min(2).max(256).regex(/^=/).describe('如 =A2*B2 或 =SUM(B2:B20)。')
});
const invalidFormula = () =>
  new ConnectorInvokeError(
    'feishu_invalid_input',
    '仅支持同一工作表内的数字四则运算、单元格引用和单个范围的汇总函数，请勿引用目标单元格。'
  );
function formulaReferences(expression: string, cell: string) {
  const target = sheetRectangle(cell + ':' + cell).first;
  const references = [];
  // Only recognize complete operands, so names, external references and nested calls cannot execute.
  let count = 0;
  for (const term of expression.slice(1).split(/[+*/-]/)) {
    if (/^\d{1,15}(?:\.\d{1,15})?$/.test(term)) continue;
    const ref = /^[A-Z]{1,5}[1-9]\d{0,6}$/.test(term)
      ? term + ':' + term
      : /^(?:SUM|AVERAGE|MIN|MAX|COUNT)\(([^()]+)\)$/.exec(term)?.[1];
    if (!ref || !sheetInput.shape.range.safeParse(ref).success) throw invalidFormula();
    const rectangle = sheetRectangle(ref);
    const { first, last, rows, columns } = rectangle;
    count += rows * columns;
    if (
      rows < 1 ||
      columns < 1 ||
      count > 10_000 ||
      (target.row >= first.row &&
        target.row <= last.row &&
        target.column >= first.column &&
        target.column <= last.column)
    )
      throw invalidFormula();
    references.push(rectangle);
  }
  return references;
}

const create = z.strictObject({ fields: recordFields });
const update = create.extend({ record_id: token });
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const label = fieldName.max(100).refine((s) => s.trim() === s && !/\p{Cc}/u.test(s));
const options = z
  .array(z.strictObject({ name: label }))
  .min(1)
  .max(100)
  .refine((items) => unique(items.map(({ name }) => name)));
const newField = z.union([
  z.strictObject({
    field_name: label,
    type: z.literal([1, 2, 5, 7]).describe('1 为文本，2 为数字，5 为日期，7 为复选框。')
  }),
  z.strictObject({
    field_name: label,
    type: z.literal([3, 4]).describe('3 为单选，4 为多选。请指定选项名称。'),
    property: z.strictObject({ options })
  })
]);
const newTable = z.strictObject({
  name: label.refine((s) => !/[/\\?*:[\]]/.test(s)),
  fields: z
    .array(newField)
    .min(1)
    .max(100)
    .refine(
      (fields) =>
        fields.length > 0 &&
        [1, 2, 5].includes(fields[0]!.type) &&
        unique(fields.map((f) => f.field_name))
    )
    .optional()
});
function batchSpec(
  action: 'create' | 'update' | 'delete',
  title: string
): Omit<CatalogOperation, 'inputSchema'> {
  return {
    name: 'bitable.records.batch_' + action,
    title,
    service: 'bitable',
    method: 'POST',
    path: '/open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/batch_' + action,
    risk: action === 'create' ? 'write' : 'high-risk-write',
    scopes: [['base:record:' + action]]
  };
}
function checkRecords(value: unknown, count: number, expected?: string[], deleting = false) {
  const receipt = z
    .object({
      records: z
        .array(z.object({ record_id: token, ...(deleting ? { deleted: z.literal(true) } : {}) }))
        .length(count)
    })
    .parse(value);
  const actual = new Set(receipt.records.map((r) => r.record_id));
  if (actual.size !== count || expected?.some((id) => !actual.has(id)))
    throw new Error('Unconfirmed Feishu batch write');
  return receipt;
}

export const tableWrites = [
  localTool(
    { ...writeSpec, name: 'sheets.values.write', title: '覆盖写入电子表格区域' },
    '覆盖指定矩形内的单元格。先读取并核对原值、工作表 ID 和范围。只接受文本和数字，不支持公式。',
    sheetInput,
    (selection, _id, get) => writeSheet(selection, get)
  ),
  localTool(
    {
      ...writeSpec,
      name: 'sheets.values.append',
      title: '追加电子表格行',
      method: 'POST',
      path: writePath + '_append',
      risk: 'write'
    },
    '从指定矩形的首列向下寻找第一个空位，插入行追加数据。空位可能在范围下方。请核对实际写入范围。仅限文本和数字。',
    sheetInput,
    (selection, _id, get) => writeSheet(selection, get, true)
  ),
  localTool(
    { ...writeSpec, name: 'sheets.values.write_formula', title: '覆盖写入单个电子表格公式' },
    '核对工作表、目标单元格和公式后再覆盖。仅支持同表 A1 引用、数字、四则运算和 SUM、AVERAGE、MIN、MAX、COUNT 单范围函数。使用大写，不加空格，不可引用目标单元格，最多引用 10000 格。',
    formula,
    ({ spreadsheetToken, sheetId, cell, formula: text }, _id, get) =>
      writeSheet(
        {
          spreadsheetToken,
          sheetId,
          range: cell + ':' + cell,
          values: [[{ type: 'formula', text }]]
        },
        get,
        false,
        formulaReferences(text, cell)
      )
  ),
  localTool(
    {
      name: 'bitable.tables.create',
      title: '新增多维表格数据表',
      service: 'bitable',
      method: 'POST',
      path: '/open-apis/bitable/v1/apps/{app_token}/tables',
      risk: 'write',
      scopes: [['base:table:create']]
    },
    '在已有多维表格中新建数据表。可省略初始字段。提供字段时，首列必须为文本、数字或日期，其余列还支持复选框、单选和多选。',
    z.strictObject({
      path: tablePath.pick({ app_token: true }),
      data: z.strictObject({ table: newTable })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'bitable/v1/apps/' + path.app_token + '/tables',
      data,
      read(value) {
        const fields = data.table.fields;
        return z
          .object({
            table_id: token,
            ...(fields
              ? {
                  default_view_id: token,
                  field_id_list: z.array(token).length(fields.length).refine(unique)
                }
              : {})
          })
          .parse(value);
      }
    })
  ),
  localTool(
    {
      name: 'bitable.fields.create',
      title: '新增多维表格字段',
      service: 'bitable',
      method: 'POST',
      path: '/open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/fields',
      risk: 'write',
      scopes: [['base:field:create']]
    },
    '向已有数据表新增一个文本、数字、日期、复选框、单选或多选字段。请先核对字段名称和类型，避免重名。',
    z.strictObject({ path: tablePath, data: newField }),
    ({ path, data }, requestId) => ({
      method: 'POST',
      path: 'bitable/v1/apps/' + path.app_token + '/tables/' + path.table_id + '/fields',
      params: { client_token: requestId() },
      data,
      read: (value) =>
        z
          .object({
            field: z.object({
              field_id: token,
              field_name: z.literal(data.field_name),
              type: z.literal(data.type)
            })
          })
          .parse(value)
    })
  ),
  localTool(
    batchSpec('create', '批量新增多维表格记录'),
    '在同一张数据表中一次新增 1 至 500 条记录。按列名填写 fields，返回每条记录的 record_id。',
    z.strictObject({
      path: tablePath,
      data: z.strictObject({ records: z.array(create).min(1).max(500) })
    }),
    ({ path, data }, requestId) => ({
      method: 'POST',
      path: recordsPath(path) + '/batch_create',
      params: { client_token: requestId() },
      data,
      read: (value) => checkRecords(value, data.records.length)
    })
  ),
  localTool(
    batchSpec('update', '批量更新多维表格记录'),
    '按查询返回的 record_id 更新同一张数据表中的 1 至 500 条记录。请先核对记录和修改内容，fields 只填写需要更改的列。',
    z.strictObject({
      path: tablePath,
      data: z.strictObject({
        records: z
          .array(update)
          .min(1)
          .max(500)
          .refine((records) => unique(records.map((r) => r.record_id)))
      })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: recordsPath(path) + '/batch_update',
      data,
      read: (value) =>
        checkRecords(
          value,
          data.records.length,
          data.records.map((r) => r.record_id)
        )
    })
  ),
  localTool(
    batchSpec('delete', '批量删除多维表格记录'),
    '删除同一张数据表中的 1 至 500 条记录。先查询并确认要删除的记录，仅传入这些记录的 record_id。',
    z.strictObject({
      path: tablePath,
      data: z.strictObject({ records: z.array(token).min(1).max(500).refine(unique) })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: recordsPath(path) + '/batch_delete',
      data,
      read: (value) => checkRecords(value, data.records.length, data.records, true)
    })
  )
];
