import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';

const token = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
export const selectionSchema = z
  .strictObject({
    fileToken: token.describe('要移动的文件 token，来自文件列表读取结果。'),
    fileType: z
      .enum(['file', 'docx', 'bitable', 'doc', 'sheet', 'mindnote', 'folder', 'slides'])
      .describe('文件类型。'),
    sourceFolderToken: token.describe('当前所在文件夹 token。'),
    targetFolderToken: token.describe('目标文件夹 token；必须与源文件夹不同。')
  })
  .refine(
    (value) =>
      value.sourceFolderToken !== value.targetFolderToken &&
      !(value.fileType === 'folder' && value.fileToken === value.targetFolderToken)
  );
const taskInput = z.strictObject({
  taskId: token.describe('移动任务 ID，来自移动文件的受理结果或任务读取。')
});
const taskEvidence = z.strictObject({
  fileToken: token,
  fileType: z.literal('folder'),
  sourceFolderToken: token,
  targetFolderToken: token,
  taskId: token
});
export type FeishuFileMoveSelection = z.infer<typeof selectionSchema>;
export type FeishuFileMoveReceipt = z.infer<typeof taskEvidence>;

/** The host serializes moves for the actual external account, applies its rate
 * budget, verifies the actual file type/current parent and manage-file plus edit
 * rights on BOTH source and target folders, and holds that scope through move().
 * Scope presence or caller-supplied metadata is not this evidence. Final gateway
 * dispatch must still check current installation/actor/resource authority.
 */
export interface FeishuFileWriteBinding {
  identity: 'user' | 'app';
  dataClasses: readonly ('personal-write' | 'enterprise-write')[];
  withAuthorizedMove(
    selection: Readonly<FeishuFileMoveSelection>,
    signal: AbortSignal,
    move: (evidence: FeishuFileMoveSelection) => Promise<void>
  ): Promise<void>;
}
export interface FeishuFileMoveReadBinding {
  identity: 'user' | 'app';
  dataClasses: readonly ('personal-read' | 'enterprise-read')[];
  /** Resolve this task from the original execution receipt and current resource
   * authority, including installation and external identity. Never adopt an
   * arbitrary caller task ID or another account's receipt. */
  authorizeTask(taskId: string, signal: AbortSignal): Promise<FeishuFileMoveReceipt | null>;
}
const invalid = () => new ConnectorInvokeError('feishu_invalid_input', '飞书文件操作参数无效。');
const denied = () =>
  new ConnectorInvokeError('feishu_file_move_denied', '未取得文件来源与目标位置的有效授权。');
const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_file_move_unconfirmed',
    '飞书文件操作结果尚未确认，请核对原资源后再决定是否重试。'
  );
function rethrow(error: unknown, signal: AbortSignal): never {
  if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
  signal.throwIfAborted();
  if (
    error instanceof ConnectionInvokeError ||
    error instanceof EgressError ||
    error instanceof ConnectorInvokeError
  )
    throw error;
  throw unconfirmed();
}
async function data(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw unconfirmed();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unconfirmed();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 1024 * 1024,
    text = '';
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
      .object({ code: z.literal(0), data: z.unknown() })
      .parse(JSON.parse(text + decoder.decode())).data;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function binding<
  T extends 'personal-read' | 'enterprise-read' | 'personal-write' | 'enterprise-write'
>(identity: unknown, classes: readonly T[], allowed: readonly T[]) {
  z.enum(['user', 'app']).parse(identity);
  if (
    !Array.isArray(classes) ||
    !classes.length ||
    classes.length > 2 ||
    classes.some((value) => !allowed.includes(value))
  )
    throw denied();
  return [...new Set(classes)];
}
function sameSelection(a: FeishuFileMoveSelection, b: FeishuFileMoveSelection) {
  return (
    a.fileToken === b.fileToken &&
    a.fileType === b.fileType &&
    a.sourceFolderToken === b.sourceFolderToken &&
    a.targetFolderToken === b.targetFolderToken
  );
}

/** Stop waiting for host metadata/serialization without granting a late result
 * permission to resume a cancelled invocation. The host promise stays observed. */
async function waitForAuthority<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      stop = () => signal.removeEventListener('abort', abort);
      void work.then(resolve, reject);
      if (signal.aborted) abort();
    });
  } finally {
    stop?.();
  }
}

/** Official drive-v1/file/move does not support concurrent calls.
 * New files/folders, root defaults and delete/copy are not implied by moving.
 * No automatic replay is safe for this external-unknown operation; the original
 * EgressService binding must disable refresh replay and use manual redirects.
 * Folder acceptance is pending, not completion; persist its task through the
 * original execution receipt before exposing a later task-status action.
 */
export function createFeishuFileWriter(options: FeishuFileWriteBinding): ConnectorDefinition {
  const dataClasses = binding(options.identity, options.dataClasses, [
    'personal-write',
    'enterprise-write'
  ]);
  const withAuthority = options.withAuthorizedMove;
  if (typeof withAuthority !== 'function') throw denied();
  return {
    id: 'feishu-file-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'move-file',
        title: '移动飞书文件',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['space:document:move'],
        dataClasses: [...dataClasses, 'external-write'],
        resourceType: 'feishu.file-move',
        businessOperation: {
          scope: 'feishu.file-move',
          objectFields: ['fileToken'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(selectionSchema),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      const parsed = selectionSchema.safeParse(input);
      if (operation !== 'move-file' || !parsed.success) throw invalid();
      const selected = Object.freeze(parsed.data);
      const lifetime = new AbortController();
      const signal = AbortSignal.any([exec.signal, lifetime.signal]);
      let accepting = true,
        started = false,
        completed = false;
      let work: Promise<void> | undefined, failure: unknown;
      let result:
        (FeishuFileMoveSelection & { outcome: 'moved' | 'pending'; taskId?: string }) | undefined;
      const move = (evidence: FeishuFileMoveSelection) => {
        const attempt = async () => {
          if (!accepting || started) throw started ? unconfirmed() : denied();
          started = true;
          const checked = selectionSchema.safeParse(evidence);
          if (!checked.success || !sameSelection(selected, checked.data)) throw denied();
          signal.throwIfAborted();
          const response = await exec.fetch(
            `https://open.feishu.cn/open-apis/drive/v1/files/${encodeURIComponent(selected.fileToken)}/move`,
            {
              method: 'POST',
              redirect: 'manual',
              signal,
              headers: {
                accept: 'application/json',
                'content-type': 'application/json; charset=utf-8'
              },
              body: JSON.stringify({
                type: selected.fileType,
                folder_token: selected.targetFolderToken
              })
            }
          );
          const receipt = z
            .object({ task_id: token.optional() })
            .parse(await data(response, signal));
          signal.throwIfAborted();
          if (selected.fileType === 'folder') {
            if (!receipt.task_id) throw unconfirmed();
            result = { ...selected, outcome: 'pending', taskId: receipt.task_id };
          } else {
            if (receipt.task_id) throw unconfirmed();
            result = { ...selected, outcome: 'moved' };
          }
          completed = true;
        };
        const pending = attempt().catch((error: unknown) => {
          if (
            failure === undefined ||
            (error instanceof EgressError && error.code === 'egress_audit_failed')
          )
            failure = error;
          throw error;
        });
        work ??= pending;
        return pending;
      };
      try {
        try {
          await waitForAuthority(withAuthority(selected, signal, move), signal);
          if (!completed) throw unconfirmed();
        } catch (error) {
          failure ??= error;
        } finally {
          accepting = false;
          lifetime.abort();
          await work?.catch(() => {});
        }
        if (failure !== undefined) rethrow(failure, exec.signal);
        if (!result) throw unconfirmed();
        return result;
      } catch (error) {
        rethrow(error, exec.signal);
      }
    }
  };
}

/** Separate read grant: task status is not authorized merely by a move scope. */
export function createFeishuFileMoveReader(
  options: FeishuFileMoveReadBinding
): ConnectorDefinition {
  const dataClasses = binding(options.identity, options.dataClasses, [
    'personal-read',
    'enterprise-read'
  ]);
  const authorize = options.authorizeTask;
  if (typeof authorize !== 'function') throw denied();
  return {
    id: 'feishu-file-move-status',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'read-move-task',
        title: '查看飞书文件移动结果',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: ['drive:drive.metadata:readonly'],
        dataClasses,
        resourceType: 'feishu.file-move-task',
        inputSchema: z.toJSONSchema(taskInput),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec) {
      exec.signal.throwIfAborted();
      const parsed = taskInput.safeParse(input);
      if (operation !== 'read-move-task' || !parsed.success) throw invalid();
      try {
        const evidence = taskEvidence.safeParse(
          await waitForAuthority(authorize(parsed.data.taskId, exec.signal), exec.signal)
        );
        exec.signal.throwIfAborted();
        if (!evidence.success || evidence.data.taskId !== parsed.data.taskId) throw denied();
        const receipt = evidence.data;
        const { taskId: _taskId, ...selection } = receipt;
        if (!selectionSchema.safeParse(selection).success) throw denied();
        const response = await exec.fetch(
          `https://open.feishu.cn/open-apis/drive/v1/files/task_check?task_id=${encodeURIComponent(receipt.taskId)}`,
          {
            method: 'GET',
            redirect: 'manual',
            signal: exec.signal,
            headers: { accept: 'application/json' }
          }
        );
        const result = z
          .object({ status: z.enum(['success', 'fail', 'process']) })
          .parse(await data(response, exec.signal));
        exec.signal.throwIfAborted();
        return {
          ...receipt,
          outcome:
            result.status === 'success' ? 'moved' : result.status === 'fail' ? 'failed' : 'pending'
        };
      } catch (error) {
        rethrow(error, exec.signal);
      }
    }
  };
}
