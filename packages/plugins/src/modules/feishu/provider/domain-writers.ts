import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';

const identifier = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const taskTime = z
  .object({
    timestamp: z
      .string()
      .regex(/^(0|[1-9]\d{0,14})$/)
      .refine((value) => Number(value) <= 8_640_000_000_000_000)
      .describe('Unix 毫秒级时间戳字符串。'),
    is_all_day: z.boolean().describe('是否全天。')
  })
  .strict()
  .describe('任务时间点。');
const changes = z
  .object({
    summary: z
      .string()
      .min(1)
      .max(3000)
      .refine((value) => value.trim().length > 0)
      .optional()
      .describe('新的任务标题。'),
    description: z.string().max(3000).optional().describe('新的任务描述。'),
    start: taskTime.optional().describe('新的开始时间。'),
    due: taskTime.optional().describe('新的截止时间。')
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined));
const taskInput = z
  .object({ taskId: identifier.describe('任务 ID，来自读取任务结果。'), changes })
  .strict();
const range = z
  .string()
  .max(40)
  .regex(/^[A-Z]{1,5}[1-9]\d{0,6}:[A-Z]{1,5}[1-9]\d{0,6}$/);

export function sheetRectangle(value: string) {
  const positions = value.split(':').map((cell) => {
    const match = /^([A-Z]+)(\d+)$/.exec(cell)!;
    let column = 0;
    for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
    return { row: Number(match[2]), column };
  });
  const first = positions[0]!,
    last = positions[1]!;
  return { rows: last.row - first.row + 1, columns: last.column - first.column + 1, first, last };
}
const scalar = z.union([
  // Formula and mention objects require separate consent.
  z
    .string()
    .max(40_000)
    .refine((value) => !/^\s*=/.test(value)),
  z.number().finite()
]);
export const sheetInput = z
  .object({
    spreadsheetToken: identifier.describe('电子表格 token，来自读取结果。'),
    sheetId: identifier.describe('工作表 ID。'),
    range: range.describe('A1 记法矩形区域，如 A1:B3；values 必须与其行列数完全一致。'),
    values: z
      .array(z.array(scalar).min(1).max(100))
      .min(1)
      .max(5000)
      .describe('按行写入的字符串或数字矩阵；总单元格不超过 10000。')
  })
  .strict()
  .superRefine((value, context) => {
    if (!range.safeParse(value.range).success) return;
    const dimensions = sheetRectangle(value.range);
    if (
      dimensions.rows < 1 ||
      dimensions.columns < 1 ||
      dimensions.rows !== value.values.length ||
      value.values.some((row) => row.length !== dimensions.columns) ||
      dimensions.rows * dimensions.columns > 10_000 ||
      Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024
    ) {
      context.addIssue({ code: 'custom', message: 'A bounded, exact rectangle is required.' });
    }
  });
const sheetSelection = z
  .object({ spreadsheetToken: identifier, sheetId: identifier, range })
  .strict();
const sheetEvidence = sheetSelection
  .extend({
    rowCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    columnCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
  })
  .strict();

export type FeishuSheetWriteSelection = z.infer<typeof sheetSelection>;
export type FeishuSheetWriteEvidence = z.infer<typeof sheetEvidence>;
export interface FeishuDomainWriteBinding {
  readonly identity: 'user' | 'app';
  readonly dataClasses: readonly ('personal-write' | 'enterprise-write')[];
  /** Trusted host reads current installation/resource authority and actual grid metadata.
   * Caller/model-provided dimensions or a cached frontend assertion are not evidence.
   * Return null when the exact selected rectangle is not currently authorized.
   */
  readonly authorizeSheetRange: (
    selection: Readonly<FeishuSheetWriteSelection>,
    signal: AbortSignal
  ) => Promise<FeishuSheetWriteEvidence | null>;
}

const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_write_unconfirmed',
    '飞书修改结果尚未确认，请核对原资源后再决定是否重试。'
  );
const denied = () =>
  new ConnectorInvokeError('feishu_write_range_denied', '未取得当前工作表范围的有效写入授权。');

async function responseData(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw unconfirmed();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unconfirmed();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 2 * 1024 * 1024,
    text = '';
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) throw unconfirmed();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return z
      .object({ code: z.literal(0), data: z.unknown() })
      .parse(JSON.parse(text + decoder.decode())).data;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Unregistered protocol adapter, separate from the read transport.
 * Official task-v2/task/patch and sheets-v3/data-operation/write-data-to-a-single-range.
 * Identity/source are trusted host bindings, not token-type or resource proofs.
 * Installation, OAuth token identity, domain grant and exact resource authority
 * must still be checked by the original execution chain at final gateway send.
 * The range callback is a preflight: Feishu PUT has no documented conditional
 * grid-boundary fence. Concurrent external grid shrink remains a platform limit.
 * EgressService owns markEffectStarted at send; neither operation has a documented
 * idempotency contract. Lost/invalid responses never authorize automatic replay.
 */
export function createFeishuDomainWriter(options: FeishuDomainWriteBinding): ConnectorDefinition {
  const binding = z
    .object({
      identity: z.enum(['user', 'app']),
      dataClasses: z
        .array(z.enum(['personal-write', 'enterprise-write']))
        .min(1)
        .max(2),
      authorizeSheetRange: z.custom<FeishuDomainWriteBinding['authorizeSheetRange']>(
        (value) => typeof value === 'function'
      )
    })
    .strict()
    .parse(options);
  const dataClasses = [...new Set(binding.dataClasses), 'external-write' as const];
  return {
    id: 'feishu-domain-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'update-task-fields',
        title: '修改飞书任务',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['task:task:writeonly'],
        dataClasses,
        resourceType: 'feishu.task',
        businessOperation: { scope: 'feishu.task', objectFields: ['taskId'], checkTool: '' },
        inputSchema: z.toJSONSchema(taskInput),
        timeoutMs: 30_000
      },
      {
        id: 'write-sheet-range',
        title: '修改飞书表格范围',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['sheets:spreadsheet'],
        dataClasses,
        resourceType: 'feishu.sheet-range',
        businessOperation: {
          scope: 'feishu.sheet',
          objectFields: ['spreadsheetToken', 'sheetId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(sheetInput),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      const task = operation === 'update-task-fields' ? taskInput.safeParse(input) : null;
      const sheet = operation === 'write-sheet-range' ? sheetInput.safeParse(input) : null;
      if (!task?.success && !sheet?.success)
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书修改参数无效。');
      if (sheet?.success) {
        const selection = Object.freeze(
          sheetSelection.parse({
            spreadsheetToken: sheet.data.spreadsheetToken,
            sheetId: sheet.data.sheetId,
            range: sheet.data.range
          })
        );
        try {
          const evidence = sheetEvidence.safeParse(
            await binding.authorizeSheetRange(selection, exec.signal)
          );
          exec.signal.throwIfAborted();
          const { last } = sheetRectangle(selection.range);
          if (
            !evidence.success ||
            evidence.data.spreadsheetToken !== selection.spreadsheetToken ||
            evidence.data.sheetId !== selection.sheetId ||
            evidence.data.range !== selection.range ||
            last.row > evidence.data.rowCount ||
            last.column > evidence.data.columnCount
          )
            throw denied();
        } catch {
          exec.signal.throwIfAborted();
          throw denied();
        }
      }
      try {
        const url = task?.success
          ? `https://open.feishu.cn/open-apis/task/v2/tasks/${encodeURIComponent(task.data.taskId)}?user_id_type=open_id`
          : `https://open.feishu.cn/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(sheet!.data!.spreadsheetToken)}/values`;
        const updatedFields = task?.success
          ? Object.keys(task.data.changes).filter(
              (key) => task.data.changes[key as keyof typeof task.data.changes] !== undefined
            )
          : [];
        const body = task?.success
          ? { task: task.data.changes, update_fields: updatedFields }
          : {
              valueRange: {
                range: `${sheet!.data!.sheetId}!${sheet!.data!.range}`,
                values: sheet!.data!.values
              }
            };
        exec.signal.throwIfAborted();
        const response = await exec.fetch(url, {
          method: task?.success ? 'PATCH' : 'PUT',
          signal: exec.signal,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(body)
        });
        const data = await responseData(response, exec.signal);
        exec.signal.throwIfAborted();
        if (task?.success) {
          if (
            z.object({ task: z.object({ guid: identifier }) }).parse(data).task.guid !==
            task.data.taskId
          )
            throw unconfirmed();
          return { taskId: task.data.taskId, outcome: 'updated', updatedFields };
        }
        const selected = sheet!.data!;
        const receipt = z
          .object({
            spreadsheetToken: identifier,
            updatedRange: z.string(),
            updatedRows: z.number().int(),
            updatedColumns: z.number().int(),
            updatedCells: z.number().int(),
            revision: z.number().int().nonnegative()
          })
          .parse(data);
        const dimensions = sheetRectangle(selected.range);
        if (
          receipt.spreadsheetToken !== selected.spreadsheetToken ||
          receipt.updatedRange !== `${selected.sheetId}!${selected.range}` ||
          receipt.updatedRows !== dimensions.rows ||
          receipt.updatedColumns !== dimensions.columns ||
          receipt.updatedCells !== dimensions.rows * dimensions.columns
        )
          throw unconfirmed();
        return {
          spreadsheetToken: selected.spreadsheetToken,
          sheetId: selected.sheetId,
          range: selected.range,
          outcome: 'updated',
          updatedCells: receipt.updatedCells,
          revision: receipt.revision
        };
      } catch (error) {
        // A sent request with a failed required audit must remain visibly failed
        // even when that same audit attempt also cancels the invocation.
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw unconfirmed();
      }
    }
  };
}
