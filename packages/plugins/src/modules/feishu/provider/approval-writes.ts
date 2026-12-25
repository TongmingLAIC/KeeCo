import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const resource = z
  .object({
    approvalCode: id.describe('审批定义 code，标识一类审批流程。'),
    instanceCode: id.describe('审批实例 code，标识一次具体申请。')
  })
  .strict();
const taskInput = resource
  .extend({
    taskId: id.describe('审批任务 ID，来自读取审批实例结果。'),
    comment: z.string().max(4000).optional().describe('审批意见（可选）。')
  })
  .strict();
const commentInput = resource
  .extend({
    commentId: id.describe('要修改的评论 ID，来自评论读取结果。'),
    text: z
      .string()
      .min(1)
      .max(4000)
      .refine((text) => text.trim().length > 0)
      .describe('新的评论文本。')
  })
  .strict();
const action = z.enum(['approve-task', 'reject-task']);
const taskEvidence = resource
  .extend({
    action,
    taskId: id,
    actorOpenId: id,
    reviewerOpenId: id,
    taskStatus: z.literal('PENDING'),
    instanceStatus: z.literal('PENDING'),
    requiresHandwrittenSignature: z.boolean(),
    branchForm: z.unknown()
  })
  .strict();
const cancellationEvidence = resource
  .extend({
    actorOpenId: id,
    submitterOpenId: id,
    instanceStatus: z.enum(['PENDING', 'APPROVED']),
    cancellationRuleAllowed: z.literal(true),
    requiresHandwrittenSignature: z.boolean()
  })
  .strict();
const commentEvidence = resource
  .extend({
    commentId: id,
    actorOpenId: id,
    disableBot: z.boolean(),
    comment: z.unknown()
  })
  .strict();
const commentRecord = z
  .object({
    id,
    commentator: id,
    is_delete: z.literal(0),
    content: z.string().max(64_000),
    create_time: z.string().regex(/^\d+$/).optional(),
    update_time: z.string().regex(/^\d+$/).optional(),
    at_info_list: z.array(z.never()).max(0).optional(),
    extra: z.enum(['', '{}']).optional(),
    // Replies are separate comments; this operation neither replaces nor creates them.
    replies: z.array(z.unknown()).max(1000).optional()
  })
  .strict();
const plainComment = z
  .object({ text: z.string().max(64_000), files: z.array(z.never()).max(0).optional() })
  .strict();
const control = z.discriminatedUnion('type', [
  z.object({ id, type: z.literal('input'), value: z.string().max(16_384) }).strict(),
  z.object({ id, type: z.literal('textarea'), value: z.string().max(16_384) }).strict(),
  z.object({ id, type: z.literal('number'), value: z.number().finite() }).strict()
]);
const branchForm = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('required'),
      requiredControlIds: z.array(id).min(1).max(128),
      controls: z.array(control).min(1).max(128)
    })
    .strict()
]);

export type FeishuApprovalTaskRequest = Readonly<
  z.infer<typeof taskInput> & { action: z.infer<typeof action> }
>;
export type FeishuApprovalCancelRequest = Readonly<z.infer<typeof resource>>;
export type FeishuApprovalCommentRequest = Readonly<z.infer<typeof commentInput>>;
export interface FeishuApprovalTaskEvidence {
  readonly action: 'approve-task' | 'reject-task';
  readonly approvalCode: string;
  readonly instanceCode: string;
  readonly taskId: string;
  readonly actorOpenId: string;
  readonly reviewerOpenId: string;
  readonly taskStatus: 'PENDING';
  readonly instanceStatus: 'PENDING';
  readonly requiresHandwrittenSignature: boolean;
  /** Current branch controls, verified against the real definition and instance.
   * {kind:'none'} or {kind:'required',requiredControlIds,controls}; only input,
   * textarea and finite-number controls are supported in this limited adapter.
   */
  readonly branchForm: unknown;
}
export interface FeishuApprovalCancelEvidence extends FeishuApprovalCancelRequest {
  readonly actorOpenId: string;
  readonly submitterOpenId: string;
  readonly instanceStatus: 'PENDING' | 'APPROVED';
  readonly cancellationRuleAllowed: boolean;
  readonly requiresHandwrittenSignature: boolean;
}
export interface FeishuApprovalCommentEvidence {
  readonly approvalCode: string;
  readonly instanceCode: string;
  readonly commentId: string;
  readonly actorOpenId: string;
  /** Derive from the actual approval type and authorized notification behavior.
   * The official API requires false for custom approvals, true otherwise.
   * This must not be a frontend claim or an unconditional silent-mode default.
   */
  readonly disableBot: boolean;
  /** Complete selected platform comment, with actual commentator and content. */
  readonly comment: unknown;
}
export interface FeishuApprovalWriteBinding {
  readonly identity: 'app';
  readonly dataClasses: readonly 'enterprise-write'[];
  readonly authorizeTask: (
    request: FeishuApprovalTaskRequest,
    signal: AbortSignal
  ) => Promise<FeishuApprovalTaskEvidence | null>;
  readonly authorizeCancel: (
    request: FeishuApprovalCancelRequest,
    signal: AbortSignal
  ) => Promise<FeishuApprovalCancelEvidence | null>;
  readonly authorizeCommentEdit: (
    request: FeishuApprovalCommentRequest,
    signal: AbortSignal
  ) => Promise<FeishuApprovalCommentEvidence | null>;
}

// Only fixed errors created by this module may cross the host-evidence boundary.
// A host adapter's ConnectorInvokeError may still contain platform/private text.
class ApprovalGuardError extends ConnectorInvokeError {}
const denied = () =>
  new ApprovalGuardError(
    'feishu_approval_denied',
    '未取得该审批操作所需的当前身份、流程与资源授权。'
  );
const unsupported = () =>
  new ApprovalGuardError(
    'feishu_approval_unsupported',
    '此审批流程包含尚未支持的处理要求，请在飞书中处理。'
  );
const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_approval_unconfirmed',
    '飞书审批操作结果尚未确认，请核对原审批后再决定是否重试。'
  );

async function waitForAuthority<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  let cancellation: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
      new Promise<never>((_, reject) => {
        // Give an audit failure already propagating through the current gateway
        // turn a chance to settle. Never wait indefinitely for a hung host.
        const abort = () => {
          cancellation = setTimeout(() => reject(signal.reason), 0);
        };
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
    clearTimeout(cancellation);
  }
}

const publicEgressCode = z.enum([
  'egress_origin_refused',
  'egress_redirect_refused',
  'egress_data_class_refused',
  'egress_request_failed',
  'egress_audit_failed'
]);
const publicAuthorityCode = z.enum([
  'connector_unknown',
  'operation_unknown',
  'connector_operation_updated',
  'connector_canceled',
  'host_unsupported',
  'provider_missing',
  'connection_required',
  'connection_forbidden',
  'connection_reauth',
  'connection_scope',
  'connection_expired',
  'authorization_refused',
  'authorization_offline',
  'connector_invocation_failed'
]);
function rethrowPublic(error: unknown, signal: AbortSignal): never {
  if (error instanceof EgressError && error.code === 'egress_audit_failed')
    throw new EgressError('egress_audit_failed', '出站审计暂不可用');
  signal.throwIfAborted();
  if (error instanceof ConnectionInvokeError) {
    const code = publicAuthorityCode.safeParse(error.code);
    if (code.success) {
      const status =
        error.status !== undefined &&
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status <= 599
          ? error.status
          : undefined;
      throw new ConnectionInvokeError(code.data, '当前审批操作的授权不可用。', status);
    }
  }
  if (error instanceof EgressError) {
    const code = publicEgressCode.safeParse(error.code);
    if (code.success) throw new EgressError(code.data, '审批出站请求未能确认。');
  }
  // Neither a credential source nor a transport may supply arbitrary public
  // ConnectorInvokeError text, token-expired hints or replay permissions.
  throw unconfirmed();
}

function sameResource(a: z.infer<typeof resource>, b: z.infer<typeof resource>) {
  return a.approvalCode === b.approvalCode && a.instanceCode === b.instanceCode;
}
function taskForm(value: unknown): string | undefined {
  const result = branchForm.safeParse(value);
  if (!result.success) throw unsupported();
  if (result.data.kind === 'none') return undefined;
  const { requiredControlIds, controls } = result.data;
  const required = new Set(requiredControlIds);
  const supplied = new Set(controls.map((item) => item.id));
  if (
    required.size !== requiredControlIds.length ||
    supplied.size !== controls.length ||
    required.size !== supplied.size ||
    [...required].some((key) => !supplied.has(key))
  )
    throw unsupported();
  const form = JSON.stringify(controls);
  if (new TextEncoder().encode(form).byteLength > 128 * 1024) throw unsupported();
  return form;
}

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

/** Unregistered app-token native-approval protocol adapter; no instance/comment
 * creation, admin impersonation, delegation, signature, attachment or mention.
 * Official approval-v4 task/{approve,reject}, instance/cancel,
 * instance-comment/create and instance/approval-instance-form-control-parameters.
 *
 * Platform compatibility with approval:approval:readonly is NOT decision authority:
 * only explicit task/instance/comment write scopes are declared here. Factory
 * identity does not verify an actual token's type, app or external account.
 *
 * The trusted host must use existing action declarations, current native task,
 * definition, instance and actual platform rules, and authorize the real caller
 * to act as the selected reviewer/submitter/comment author. Boolean evidence,
 * branchForm and disableBot alone grant nothing. Missing/unavailable real facts
 * must yield null, not guessed reviewers, rules or an invented branch-free flow.
 * Final egress authority must bind the original action, exact targets, actor,
 * opinion/comment payload and branch form to the current installation and grant.
 * These preflight facts are not a new authority or an atomic workflow-state CAS.
 * Cancellation permits only the current event-loop turn to settle an already
 * propagating host audit failure; it cannot capture arbitrary future failures.
 * The host still owns closing/settling its original read capability and ledger.
 *
 * Only submitter cancellation is implemented. An administrator's configuration
 * may allow withdrawal, but an admin ID must never masquerade as the submitter.
 * Canceling APPROVED can return the instance to PENDING; a successful empty API
 * response acknowledges the request, not a verified final workflow status.
 * EgressService owns final-send effect marking and audit; no automatic replay.
 */
export function createFeishuApprovalWriter(
  options: FeishuApprovalWriteBinding
): ConnectorDefinition {
  const binding = z
    .object({
      identity: z.literal('app'),
      dataClasses: z.array(z.literal('enterprise-write')).length(1),
      authorizeTask: z.custom<FeishuApprovalWriteBinding['authorizeTask']>(
        (value) => typeof value === 'function'
      ),
      authorizeCancel: z.custom<FeishuApprovalWriteBinding['authorizeCancel']>(
        (value) => typeof value === 'function'
      ),
      authorizeCommentEdit: z.custom<FeishuApprovalWriteBinding['authorizeCommentEdit']>(
        (value) => typeof value === 'function'
      )
    })
    .strict()
    .parse(options);
  const dataClasses = [...binding.dataClasses, 'external-write' as const];
  return {
    id: 'feishu-approval-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'approve-task',
        title: '同意飞书审批任务',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['approval:task'],
        dataClasses,
        resourceType: 'feishu.approval-task',
        businessOperation: {
          scope: 'feishu.approval-instance',
          objectFields: ['approvalCode', 'instanceCode'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(taskInput),
        timeoutMs: 30_000
      },
      {
        id: 'reject-task',
        title: '拒绝飞书审批任务',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['approval:task'],
        dataClasses,
        resourceType: 'feishu.approval-task',
        businessOperation: {
          scope: 'feishu.approval-instance',
          objectFields: ['approvalCode', 'instanceCode'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(taskInput),
        timeoutMs: 30_000
      },
      {
        id: 'cancel-instance',
        title: '撤回飞书审批实例',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['approval:instance'],
        dataClasses,
        resourceType: 'feishu.approval-instance',
        businessOperation: {
          scope: 'feishu.approval-instance',
          objectFields: ['approvalCode', 'instanceCode'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(resource),
        timeoutMs: 30_000
      },
      {
        id: 'edit-comment',
        title: '修改飞书审批评论',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['approval:instance.comment'],
        dataClasses,
        resourceType: 'feishu.approval-comment',
        businessOperation: {
          scope: 'feishu.approval-comment',
          objectFields: ['approvalCode', 'instanceCode', 'commentId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(commentInput),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      const signal = exec.signal;
      const fetch = exec.fetch;
      signal.throwIfAborted();
      const task = action.safeParse(operation).success ? taskInput.safeParse(input) : null;
      const cancel = operation === 'cancel-instance' ? resource.safeParse(input) : null;
      const comment = operation === 'edit-comment' ? commentInput.safeParse(input) : null;
      if (!task?.success && !cancel?.success && !comment?.success)
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书审批操作参数无效。');
      let path: string, body: Record<string, unknown>;
      let target: z.infer<typeof resource> & { taskId?: string; commentId?: string };
      let commentActor: string | undefined;
      try {
        if (task?.success) {
          const selected = Object.freeze({ ...task.data, action: action.parse(operation) });
          const checked = taskEvidence.safeParse(
            await waitForAuthority(() => binding.authorizeTask(selected, signal), signal)
          );
          signal.throwIfAborted();
          if (
            !checked.success ||
            !sameResource(selected, checked.data) ||
            checked.data.action !== selected.action ||
            checked.data.taskId !== selected.taskId ||
            checked.data.actorOpenId !== checked.data.reviewerOpenId
          )
            throw denied();
          if (checked.data.requiresHandwrittenSignature) throw unsupported();
          const form = taskForm(checked.data.branchForm);
          path = `tasks/${selected.action === 'approve-task' ? 'approve' : 'reject'}`;
          body = {
            approval_code: selected.approvalCode,
            instance_code: selected.instanceCode,
            task_id: selected.taskId,
            user_id: checked.data.actorOpenId,
            ...(selected.comment === undefined ? {} : { comment: selected.comment }),
            ...(form === undefined ? {} : { form })
          };
          target = {
            approvalCode: selected.approvalCode,
            instanceCode: selected.instanceCode,
            taskId: selected.taskId
          };
        } else if (cancel?.success) {
          const selected = Object.freeze(cancel.data);
          const checked = cancellationEvidence.safeParse(
            await waitForAuthority(() => binding.authorizeCancel(selected, signal), signal)
          );
          signal.throwIfAborted();
          if (
            !checked.success ||
            !sameResource(selected, checked.data) ||
            checked.data.actorOpenId !== checked.data.submitterOpenId
          )
            throw denied();
          if (checked.data.requiresHandwrittenSignature) throw unsupported();
          path = 'instances/cancel';
          body = {
            approval_code: selected.approvalCode,
            instance_code: selected.instanceCode,
            user_id: checked.data.submitterOpenId
          };
          target = selected;
        } else {
          const selected = Object.freeze(comment!.data!);
          const checked = commentEvidence.safeParse(
            await waitForAuthority(() => binding.authorizeCommentEdit(selected, signal), signal)
          );
          signal.throwIfAborted();
          if (
            !checked.success ||
            !sameResource(selected, checked.data) ||
            checked.data.commentId !== selected.commentId
          )
            throw denied();
          const original = commentRecord.safeParse(checked.data.comment);
          if (
            !original.success ||
            original.data.id !== selected.commentId ||
            original.data.commentator !== checked.data.actorOpenId
          )
            throw denied();
          plainComment.parse(JSON.parse(original.data.content));
          path = `instances/${encodeURIComponent(selected.instanceCode)}/comments`;
          commentActor = checked.data.actorOpenId;
          body = {
            comment_id: selected.commentId,
            content: JSON.stringify({ text: selected.text }),
            disable_bot: checked.data.disableBot
          };
          target = {
            approvalCode: selected.approvalCode,
            instanceCode: selected.instanceCode,
            commentId: selected.commentId
          };
        }
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed')
          throw new EgressError('egress_audit_failed', '出站审计暂不可用');
        signal.throwIfAborted();
        if (error instanceof ApprovalGuardError) throw error;
        throw denied();
      }
      const url = new URL(`https://open.feishu.cn/open-apis/approval/v4/${path}`);
      url.searchParams.set('user_id_type', 'open_id');
      if (commentActor) url.searchParams.set('user_id', commentActor);
      try {
        signal.throwIfAborted();
        const response = await fetch(url, {
          method: 'POST',
          signal: signal,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(body)
        });
        const data = await responseData(response, signal);
        signal.throwIfAborted();
        if (operation === 'edit-comment') {
          if (z.object({ comment_id: id }).parse(data).comment_id !== target.commentId)
            throw unconfirmed();
        } else z.object({}).strict().parse(data);
        return { ...target, action: operation, outcome: 'acknowledged' };
      } catch (error) {
        rethrowPublic(error, signal);
      }
    }
  };
}
