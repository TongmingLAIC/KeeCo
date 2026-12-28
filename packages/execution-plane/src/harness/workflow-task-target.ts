import { z } from 'zod';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import type {
  BoundWorkflowTask,
  ExecutionRuntimeContext,
  ExecutionTarget,
  InvocationContext,
  RunStore,
  ToolCapability
} from '@keeco/agent-runtime';
import { toolUserArguments, WORKFLOW_TASK_CAPABILITY_ID } from '@keeco/agent-runtime';
import { WORKFLOW_IDEMPOTENCY_PREFIX } from './workflow-runtime.js';

/**
 * T4 工作流执行闭环: the execution target behind the `workflow.task`
 * capability (§6.3 “Agent 可调用的具名任务”).
 *
 * One dispatch = ONE tracked workflow_executions row (the same production
 * table and the same claim → submit → reconcile machinery as every other
 * workflow execution — no parallel ledger):
 *
 * - the row carries the SEALED pin from the run's binding (§5.1.3 接纳时
 *   固定工作流配置), so admitted and executed content cannot diverge;
 * - the delivery key `agent-task:{parentRunId}:{callId}` converges a retried
 *   attempt or replayed dispatch to the SAME sub-task (重复提交) — a replay
 *   never trips the per-run task limit, because convergence is checked
 *   BEFORE the limit;
 * - the parent's cancel signal and the sub-task deadline both route through
 *   the runtime's own cancel path (which also cancels the child's ledger
 *   run) with a bounded grace window; a child that does not converge in
 *   grace settles the receipt as `external-unknown` (§5.2.7 无法确认外部操作
 *   是否成功时标记结果未知，不盲目重试);
 * - workflow-lane runs (idempotencyKey `workflow:`) never get sub-tasks:
 *   depth is capped at one level, so recursive/cyclic invocation is refused
 *   before any row exists (校验最大深度以阻止循环调用).
 */

/** The workflow_executions projection a parent attempt polls. */
export interface WorkflowSubtaskRow {
  readonly executionId: string;
  readonly workflowId: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly failureCode: string;
  readonly output: unknown;
  readonly agentRunId: string;
}

/**
 * The runtime surface this target needs. `PgWorkflowRuntime` satisfies it
 * structurally (createSubtask/findSubtask/subtaskStatus/countSubtasks beside
 * its own requestCancel — SQL stays with every other workflow_executions
 * statement); the seam exists so tests can fake the lane without PostgreSQL.
 */
export interface WorkflowSubtaskPort {
  /** Converge lookup by delivery key (an existing sub-task for this call). */
  findSubtask(
    tenantId: string,
    parentRunId: string,
    callId: string
  ): Promise<WorkflowSubtaskRow | null>;
  createSubtask(input: {
    tenantId: string;
    createdBy: string;
    parentRunId: string;
    callId: string;
    pin: BoundWorkflowTask;
    payload: unknown;
  }): Promise<WorkflowSubtaskRow>;
  subtaskStatus(tenantId: string, executionId: string): Promise<WorkflowSubtaskRow | null>;
  countSubtasks(tenantId: string, parentRunId: string): Promise<number>;
  requestCancel(tenantId: string, executionId: string): Promise<boolean>;
}

/** Typed guard failure — the code lands verbatim in the call's error record. */
class WorkflowTaskError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'WorkflowTaskError';
  }
}

export interface WorkflowTaskTargetOptions {
  store: RunStore;
  /** Lazily resolved: the runtime is composed after the target in both entrypoints. */
  subtasks: () => WorkflowSubtaskPort | null;
  /** Kicks the workflow pump so a freshly created sub-task is claimed promptly. */
  wake: () => void;
  /** Wall-clock bound for one sub-task as seen from the parent's attempt. */
  taskTimeoutMs?: number;
  /** Grace window after requesting cancel before the receipt turns unknown. */
  cancelGraceMs?: number;
  /** Sub-task status poll interval while the parent attempt waits. */
  pollIntervalMs?: number;
  /** Per-run sub-task bound (校验最大步数). */
  maxTasksPerRun?: number;
  now?: () => Date;
}

const workflowTaskToolSchema = z.strictObject({
  operation: z.enum(['run']),
  payload: z.unknown().default({})
});

const TERMINAL_STATUSES = new Set<WorkflowSubtaskRow['status']>([
  'succeeded',
  'failed',
  'cancelled'
]);

function workflowTaskFailure(error: unknown): { code: string; message: string } {
  if (error instanceof z.ZodError) {
    const violations = error.issues.map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.map((part) => String(part)).join('.') : 'arguments';
      return `"${path}" ${issue.message}`;
    });
    return {
      code: 'invalid_tool_input',
      message: `invalid arguments: ${violations.join('; ')}. Supply correct parameters before retrying.`
    };
  }
  if (error instanceof WorkflowTaskError) return { code: error.code, message: error.message };
  return {
    code: 'workflow_task_failed',
    message: error instanceof Error ? error.message : 'Workflow sub-task failed'
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<'slept' | 'aborted'> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve('aborted');
    const timer = setTimeout(() => resolve('slept'), ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve('aborted');
      },
      { once: true }
    );
  });
}

export class WorkflowTaskTarget implements ExecutionTarget {
  readonly id = 'workflow-task-target';
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  private closed = false;
  private readonly controllers = new Set<AbortController>();
  private readonly jobs = new Set<Promise<ExecutionReceipt>>();

  constructor(private readonly options: WorkflowTaskTargetOptions) {}

  canExecute(capabilityId: string): boolean {
    return !this.closed && capabilityId === WORKFLOW_TASK_CAPABILITY_ID;
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    if (capabilityId !== WORKFLOW_TASK_CAPABILITY_ID) return null;
    return {
      id: WORKFLOW_TASK_CAPABILITY_ID,
      version: '1.0.0',
      // A workflow may perform external writes; conservative classification
      // keeps the approval gate in front of every sub-task dispatch.
      sideEffect: 'external-unknown',
      description:
        'Run the bound workflow once as a named sub-task. `payload` is the workflow input value and must match the workflow input contract; the result reports the sub-task status, its execution id and the workflow output. A timed-out or interrupted sub-task settles with an unknown outcome and must not be blindly repeated.',
      inputSchema: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: ['run'] },
          payload: {
            description:
              'The workflow input JSON value (the published workflow input contract applies).'
          }
        },
        required: ['operation']
      },
      async run() {
        throw new Error('工作流子任务需要封存派发。');
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers)
      controller.abort(new Error('工作流子任务目标已关闭。'));
    await Promise.allSettled([...this.jobs]);
  }

  execute(command: ExecutionCommand, runtime?: ExecutionRuntimeContext): Promise<ExecutionReceipt> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const signal = runtime?.signal
      ? AbortSignal.any([runtime.signal, controller.signal])
      : controller.signal;
    const job = this.executeCommand(command, { ...runtime, signal }).finally(() => {
      this.controllers.delete(controller);
      this.jobs.delete(job);
    });
    this.jobs.add(job);
    return job;
  }

  private async executeCommand(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    try {
      runtime?.signal?.throwIfAborted();
      if (command.capabilityId !== WORKFLOW_TASK_CAPABILITY_ID)
        throw new WorkflowTaskError('workflow_task_unavailable', 'capability is not workflow.task');
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      if (
        !invocation ||
        invocation.callId !== command.callId ||
        invocation.attemptId !== command.attemptId ||
        invocation.generation !== command.leaseGeneration
      )
        throw new WorkflowTaskError(
          'workflow_task_invocation_invalid',
          'dispatch envelope does not match the claimed call'
        );
      const subtasks = this.options.subtasks();
      if (!subtasks)
        throw new WorkflowTaskError(
          'workflow_task_unavailable',
          'workflow execution runtime unavailable; sub-task refused (fail closed)'
        );
      const run = await this.options.store.getRun(invocation.runId);
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.leaseGeneration !== command.leaseGeneration ||
        run.binding.closureDigest !== invocation.bindingDigest ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        run.input.principal?.subject.id !== invocation.principal.subjectId ||
        run.input.principal?.subject.kind !== invocation.principal.subjectKind ||
        !run.binding.tools.some(
          (entry) =>
            entry.capability === command.capabilityId &&
            entry.capabilityVersion === command.capabilityVersion
        )
      )
        throw new WorkflowTaskError(
          'workflow_task_binding_invalid',
          'run no longer matches the sealed binding backing this dispatch'
        );
      if (
        run.input.sessionContext &&
        !(await this.options.store.revalidateSessionRun?.(run.id))?.ok
      )
        throw new WorkflowTaskError(
          'session_authorization_revoked',
          'the session no longer authorizes this run'
        );
      const call = (await this.options.store.listCalls(run.id, ['dispatched'])).find(
        (entry) =>
          entry.id === command.callId &&
          entry.capabilityId === command.capabilityId &&
          entry.generation === command.leaseGeneration
      );
      if (!call)
        throw new WorkflowTaskError('workflow_task_call_invalid', 'dispatched call not found');
      // Arguments come from the committed call, not a caller-supplied envelope.
      const input = workflowTaskToolSchema.parse(toolUserArguments(call.input));
      // Depth guard: workflow-lane runs ARE sub-tasks; a sub-task spawning
      // another would be cycle-shaped, so it is refused before any row exists.
      if (run.idempotencyKey.startsWith(WORKFLOW_IDEMPOTENCY_PREFIX))
        throw new WorkflowTaskError(
          'workflow_nesting_not_allowed',
          'workflow sub-tasks cannot be started from inside a workflow execution (max depth 1)'
        );
      const sealed = run.binding.tools.find(
        (entry) => entry.capability === WORKFLOW_TASK_CAPABILITY_ID
      );
      if (!sealed?.workflow)
        throw new WorkflowTaskError(
          'workflow_task_unsealed',
          'the workflow.task capability requires its sealed workflow pin'
        );
      const principal = run.input.principal;
      if (!principal || principal.subject.kind !== 'user')
        throw new WorkflowTaskError(
          'workflow_task_user_required',
          'workflow sub-tasks require a user-subject parent run'
        );
      // Replay convergence first, limit second: a retried delivery of an
      // already-created sub-task resumes it even at the limit — the limit
      // bounds NEW fan-out, never re-observation of the same named task.
      let subtask = await subtasks.findSubtask(run.tenantId, run.id, command.callId);
      if (!subtask) {
        const limit = this.options.maxTasksPerRun ?? 4;
        if ((await subtasks.countSubtasks(run.tenantId, run.id)) >= limit)
          throw new WorkflowTaskError(
            'workflow_task_limit_exceeded',
            `at most ${limit} workflow sub-tasks per run`
          );
        subtask = await subtasks.createSubtask({
          tenantId: run.tenantId,
          createdBy: principal.subject.id,
          parentRunId: run.id,
          callId: command.callId,
          pin: sealed.workflow,
          payload: input.payload
        });
      }
      this.options.wake();
      const timeoutMs = this.options.taskTimeoutMs ?? 600_000;
      const graceMs = this.options.cancelGraceMs ?? 5_000;
      const pollMs = this.options.pollIntervalMs ?? 250;
      const now = () => (this.options.now?.() ?? new Date()).getTime();
      const deadline = now() + timeoutMs;
      let last = subtask;
      let reason: 'deadline' | 'aborted' | null = null;
      for (;;) {
        const status = await subtasks.subtaskStatus(run.tenantId, subtask.executionId);
        if (status) last = status;
        if (TERMINAL_STATUSES.has(last.status)) break;
        if (reason === null && runtime?.signal?.aborted) reason = 'aborted';
        if (reason === null && now() >= deadline) reason = 'deadline';
        if (reason !== null) {
          // Parent cancel or sub-task timeout: route through the runtime's
          // own cancel path (it also cancels the child's ledger run), then
          // wait a bounded grace for convergence. The grace wait ignores the
          // abort signal on purpose — the window exists to LEARN the child's
          // terminal state, which is exactly what an unknown receipt needs.
          await subtasks.requestCancel(run.tenantId, last.executionId);
          this.options.wake();
          const graceDeadline = now() + graceMs;
          while (!TERMINAL_STATUSES.has(last.status)) {
            if (now() >= graceDeadline) break;
            await sleep(pollMs);
            const status = await subtasks.subtaskStatus(run.tenantId, subtask.executionId);
            if (status) last = status;
          }
          break;
        }
        const slept = await sleep(pollMs, runtime?.signal);
        if (slept === 'aborted' && reason === null) reason = 'aborted';
      }
      if (TERMINAL_STATUSES.has(last.status)) {
        if (last.status === 'succeeded')
          return {
            ...base,
            outcome: 'succeeded',
            output: {
              status: 'succeeded',
              executionId: last.executionId,
              workflowId: last.workflowId,
              output: last.output ?? null
            },
            effectReport: { sideEffect: 'external-unknown', completed: true }
          };
        if (last.status === 'cancelled')
          return {
            ...base,
            outcome: 'canceled',
            error: {
              code: 'workflow_task_canceled',
              message: `workflow sub-task ${last.executionId} was cancelled before completing`
            },
            effectReport: { sideEffect: 'external-unknown', completed: false }
          };
        return {
          ...base,
          outcome: 'failed',
          error: {
            code: 'workflow_task_failed',
            message: `workflow sub-task ${last.executionId} failed: ${last.failureCode || 'unknown failure'}`
          },
          effectReport: { sideEffect: 'external-unknown', completed: false }
        };
      }
      // No terminal state even after the cancel grace window: the honest
      // settlement is UNKNOWN — the sub-task may still be performing effects,
      // so a fabricated failure (which would drive a blind retry) is worse
      // than an admission of no knowledge.
      return {
        ...base,
        outcome: 'external-unknown',
        error: {
          code: reason === 'aborted' ? 'workflow_task_canceled' : 'workflow_task_timeout',
          message: `workflow sub-task ${last.executionId} did not settle before the ${
            reason === 'aborted' ? 'parent cancellation' : 'sub-task deadline'
          }; its outcome is unknown and it must not be blindly repeated`
        },
        effectReport: { sideEffect: 'external-unknown', completed: false }
      };
    } catch (error) {
      const failure = workflowTaskFailure(error);
      return {
        ...base,
        outcome: 'failed',
        error: failure,
        effectReport: { sideEffect: 'none', completed: false }
      };
    }
  }
}
