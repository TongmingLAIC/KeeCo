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
const scalar = z.union([z.string().max(40_000), z.number().finite(), z.boolean()]);
const selectionSchema = z
  .object({
    appToken: identifier.describe('多维表格应用的 app token（来自读取结果的 appToken）。'),
    tableId: identifier.describe('数据表 ID。'),
    recordId: identifier.describe('要修改的记录 ID。'),
    fields: z
      .record(identifier, scalar)
      .refine((value) => {
        const keys = Object.keys(value);
        return (
          keys.length > 0 &&
          keys.length <= 100 &&
          Buffer.byteLength(JSON.stringify(value), 'utf8') <= 1024 * 1024
        );
      })
      .describe('要写入的字段名到标量值（字符串/数字/布尔）；至少 1 个、最多 100 个字段。')
  })
  .strict();
const evidenceSchema = z
  .object({
    appToken: identifier,
    tableId: identifier,
    recordId: identifier,
    fields: z
      .array(
        z
          .object({
            field_id: identifier,
            field_name: z.string().min(1).max(1000),
            type: z.number().int().positive()
          })
          .strict()
      )
      .min(1)
      .max(10_000),
    writableFieldIds: z.array(identifier).min(1).max(100)
  })
  .strict();

export type FeishuBaseWriteSelection = Readonly<
  Omit<z.infer<typeof selectionSchema>, 'fields'> & {
    fields: Readonly<Record<string, string | number | boolean>>;
  }
>;
export type FeishuBaseWriteEvidence = z.infer<typeof evidenceSchema>;
export interface FeishuBaseWriteBinding {
  readonly identity: 'user' | 'app';
  readonly dataClasses: readonly ('personal-write' | 'enterprise-write')[];
  /** The trusted host holds its actual table serialization boundary throughout
   * this callback, reads the complete current field catalog, checks the selected
   * record/field rights, then awaits write(evidence). Neither caller metadata nor
   * a cached UI assertion is evidence. The original gateway must still check
   * live installation, credential, resource and field rights at final dispatch.
   * The host must not skip, repeat, detach or swallow the write callback.
   */
  readonly withAuthorizedFields: (
    selection: FeishuBaseWriteSelection,
    signal: AbortSignal,
    write: (evidence: FeishuBaseWriteEvidence | null) => Promise<void>
  ) => Promise<void>;
}

const denied = () =>
  new ConnectorInvokeError('feishu_write_fields_denied', '未取得当前记录字段的有效写入授权。');
const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_write_unconfirmed',
    '飞书修改结果尚未确认，请核对原记录后再决定是否重试。'
  );

async function waitForHost(work: () => Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
  }
}

async function responseRecord(response: Response, signal: AbortSignal) {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw unconfirmed();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unconfirmed();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 2 * 1024 * 1024,
    text = '';
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) throw unconfirmed();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return z
      .object({
        code: z.literal(0),
        data: z.object({
          record: z.object({
            record_id: identifier,
            fields: z.record(z.string(), z.unknown())
          })
        })
      })
      .parse(JSON.parse(text + decoder.decode())).data.record;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function namedFields(selected: FeishuBaseWriteSelection, input: FeishuBaseWriteEvidence | null) {
  const parsed = evidenceSchema.safeParse(input);
  if (!parsed.success) throw denied();
  const evidence = parsed.data;
  if (
    evidence.appToken !== selected.appToken ||
    evidence.tableId !== selected.tableId ||
    evidence.recordId !== selected.recordId
  )
    throw denied();
  const fields = new Map<string, (typeof evidence.fields)[number]>();
  const names = new Set<string>();
  for (const field of evidence.fields) {
    if (fields.has(field.field_id) || names.has(field.field_name)) throw denied();
    fields.set(field.field_id, field);
    names.add(field.field_name);
  }
  const writable = new Set(evidence.writableFieldIds);
  return Object.entries(selected.fields).map(([id, value]) => {
    const field = fields.get(id);
    if (
      !field ||
      !writable.has(id) ||
      !(
        (field.type === 1 && typeof value === 'string') ||
        (field.type === 2 && typeof value === 'number') ||
        (field.type === 7 && typeof value === 'boolean')
      )
    )
      throw denied();
    return [field.field_name, value] as const;
  });
}

/** Unregistered limited protocol writer. Official specifications:
 * bitable-v1/app-table-record/update and bitable-v1/app-table-field/list.
 * Only existing text(1), number(2), checkbox(7) fields are supported. The PUT is
 * incremental; null clearing, selects that create options and complex cells are
 * intentionally excluded. Synced tables cannot be written by the platform;
 * platform refusal remains failure, never inferred from an invented sync flag.
 * Host serialization covers KeeCo writes, not concurrent external schema edits.
 * No platform idempotency/conditional field-schema fence is claimed. Composition
 * must use the original authorized gateway with replay disabled for this effect.
 */
export function createFeishuBaseWriter(options: FeishuBaseWriteBinding): ConnectorDefinition {
  const binding = z
    .object({
      identity: z.enum(['user', 'app']),
      dataClasses: z
        .array(z.enum(['personal-write', 'enterprise-write']))
        .min(1)
        .max(2),
      withAuthorizedFields: z.custom<FeishuBaseWriteBinding['withAuthorizedFields']>(
        (value) => typeof value === 'function'
      )
    })
    .strict()
    .parse(options);
  return {
    id: 'feishu-base-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'update-record-fields',
        title: '修改飞书多维表格记录',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['base:record:update'],
        dataClasses: [...new Set(binding.dataClasses), 'external-write'],
        resourceType: 'feishu.base-record',
        businessOperation: {
          scope: 'feishu.base-record',
          objectFields: ['appToken', 'tableId', 'recordId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(selectionSchema),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      const parsed = operation === 'update-record-fields' ? selectionSchema.safeParse(input) : null;
      if (!parsed?.success)
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书记录修改参数无效。');
      const selected: FeishuBaseWriteSelection = Object.freeze({
        ...parsed.data,
        fields: Object.freeze(parsed.data.fields)
      });
      const lifetime = new AbortController();
      const signal = AbortSignal.any([exec.signal, lifetime.signal]);
      let accepting = true,
        called = false,
        completed = false;
      let failure: unknown;
      let failed = false;
      const rememberFailure = (error: unknown) => {
        failed = true;
        if (
          !(failure instanceof EgressError && failure.code === 'egress_audit_failed') ||
          (error instanceof EgressError && error.code === 'egress_audit_failed')
        )
          failure = error;
      };
      let pending: Promise<void> | undefined;
      const write = (evidence: FeishuBaseWriteEvidence | null): Promise<void> => {
        if (!accepting || called) {
          // A prior callback may already have dispatched its effect.
          rememberFailure(called ? unconfirmed() : denied());
          return Promise.reject(failure);
        }
        called = true;
        pending = (async () => {
          signal.throwIfAborted();
          const fields = namedFields(selected, evidence);
          const body = JSON.stringify({ fields: Object.fromEntries(fields) });
          if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw denied();
          signal.throwIfAborted();
          const response = await exec.fetch(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(selected.appToken)}/tables/${encodeURIComponent(selected.tableId)}/records/${encodeURIComponent(selected.recordId)}`,
            {
              method: 'PUT',
              signal,
              headers: {
                accept: 'application/json',
                'content-type': 'application/json; charset=utf-8'
              },
              body
            }
          );
          const receipt = await responseRecord(response, signal);
          signal.throwIfAborted();
          if (
            receipt.record_id !== selected.recordId ||
            fields.some(
              ([name, value]) =>
                !Object.hasOwn(receipt.fields, name) || receipt.fields[name] !== value
            )
          )
            throw unconfirmed();
          completed = true;
        })().catch((error: unknown) => {
          rememberFailure(error);
          throw error;
        });
        // Observe failures even if a malformed host detaches the callback.
        void pending.catch(() => undefined);
        return pending;
      };
      try {
        await waitForHost(() => binding.withAuthorizedFields(selected, signal, write), signal);
        if (!completed) throw called ? unconfirmed() : denied();
      } catch (error) {
        rememberFailure(error);
      } finally {
        accepting = false;
        lifetime.abort();
        // Keep callback work owned until dispatch/body consumption has settled.
        await pending?.catch(rememberFailure);
      }
      if (failed) {
        if (failure instanceof EgressError && failure.code === 'egress_audit_failed') throw failure;
        exec.signal.throwIfAborted();
        if (
          failure instanceof ConnectionInvokeError ||
          failure instanceof EgressError ||
          failure instanceof ConnectorInvokeError
        )
          throw failure;
        throw unconfirmed();
      }
      exec.signal.throwIfAborted();
      return {
        appToken: selected.appToken,
        tableId: selected.tableId,
        recordId: selected.recordId,
        outcome: 'updated',
        fields: { ...selected.fields }
      };
    }
  };
}
