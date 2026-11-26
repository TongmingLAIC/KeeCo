import { setTimeout as delay } from 'node:timers/promises';
import {
  repositoryCloneLookupSchema,
  repositoryCloneStatusSchema,
  repositoryCloneRecoverSchema,
  type RepositoryCloneRecoveryReview,
  type RepositoryCloneView,
  type RepositoryProvider
} from '@keeco/contracts';
import {
  ConnectorInvokeError,
  type ConnectorInvokeContext,
  type ConnectorOperation
} from '@keeco/connections';

type Actor = { tenantId: string; userId: string };
/** Durable job owner supplied by the host, shared with the repository UI. */
export interface RepositoryCloneJobs {
  list(actor: Actor): Promise<RepositoryCloneView[]>;
  get(actor: Actor, id: string): Promise<RepositoryCloneView>;
  cancel(actor: Actor, id: string): Promise<RepositoryCloneView>;
  reviewRecovery?(
    id: string,
    authority: NonNullable<ConnectorInvokeContext['authority']>
  ): Promise<RepositoryCloneRecoveryReview>;
  recover?(
    id: string,
    expectedRevision: string,
    authority: NonNullable<ConnectorInvokeContext['authority']>
  ): Promise<RepositoryCloneView>;
}
const jobId = {
  type: 'string',
  description: 'Exact durable clone job ID returned by clone, clone-project or clone-jobs.'
};
export const repositoryCloneJobOperations: ConnectorOperation[] = [
  {
    id: 'clone-jobs',
    title: '查看仓库克隆任务',
    effect: 'none',
    version: '1.0.0',
    description:
      "Find jobs for this connection among the account's most recent 50 durable clone jobs. This is a bounded recent list, not a complete archive. Recover an existing job after interruption; do not start another clone to check progress.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    id: 'clone-status',
    title: '查询克隆进度',
    effect: 'none',
    version: '1.0.0',
    timeoutMs: 30_000,
    description:
      'Read an existing clone job, optionally waiting up to 20000 ms for a terminal state. Use bounded waits instead of rapid polling. Only projectReady=true confirms the project can be opened. Queued/running/canceling and interrupted are not successful completion; never restart an uncertain job automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId,
        waitMs: {
          type: 'integer',
          minimum: 0,
          maximum: 20_000,
          description: 'Bounded wait for a terminal state, in milliseconds (0-20000).'
        }
      },
      required: ['jobId'],
      additionalProperties: false
    }
  },
  {
    id: 'cancel-clone',
    title: '停止仓库克隆',
    effect: 'idempotent',
    version: '1.0.0',
    description:
      'Request cancellation of an existing clone. canceling means the process has not yet confirmed exit; query clone-status to confirm. Preserves downloaded content and never deletes or restarts a project.',
    inputSchema: {
      type: 'object',
      properties: { jobId },
      required: ['jobId'],
      additionalProperties: false
    }
  }
];

export const repositoryCloneRecoveryOperations: ConnectorOperation[] = [
  {
    id: 'review-clone-recovery',
    title: '检查保留的仓库下载',
    effect: 'none',
    version: '1.0.0',
    timeoutMs: 45_000,
    description:
      'Review an existing failed/canceled/interrupted clone. A revision confirms the retained download can be used to create the project. Server reviews inspect importable content; local-folder reviews verify the original directory and Git identity, retain current user edits, and return null file counts. This never downloads again or creates a project. Read unavailableReason when no revision is returned.',
    inputSchema: {
      type: 'object',
      properties: { jobId },
      required: ['jobId'],
      additionalProperties: false
    }
  },
  {
    id: 'recover-clone',
    title: '从已有下载恢复项目',
    effect: 'idempotent',
    version: '1.0.0',
    timeoutMs: 45_000,
    description:
      'Explicitly publish the reviewed complete retained download using its exact revision. Reuses the original job and project identity, never reclones or overwrites a destination. Only projectReady=true confirms completion.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId,
        expectedRevision: {
          type: 'string',
          pattern: '^[a-f0-9]{64}$',
          description: 'Revision from review-clone-recovery; a mismatch refuses the call.'
        },
        confirm: {
          const: true,
          description: 'Must be exactly true to publish the retained download.'
        }
      },
      required: ['jobId', 'expectedRevision', 'confirm'],
      additionalProperties: false
    }
  }
];

export const repositoryCloneResult = (clone: RepositoryCloneView) => ({
  clone,
  projectReady: clone.status === 'completed' && !!clone.projectId,
  pending: ['queued', 'running', 'canceling'].includes(clone.status)
});

export async function invokeRepositoryCloneJob(
  operation: string,
  input: Record<string, unknown>,
  context: ConnectorInvokeContext,
  provider: RepositoryProvider,
  jobs: RepositoryCloneJobs
) {
  const authority = context.authority;
  if (!authority)
    throw new ConnectorInvokeError('repository_access_denied', '当前无法访问此克隆任务。');
  const signal = AbortSignal.any([authority.lifetime, ...(context.signal ? [context.signal] : [])]);
  const validate = async () => {
    signal.throwIfAborted();
    await authority.revalidate();
    signal.throwIfAborted();
  };
  const actor = { tenantId: authority.tenantId, userId: authority.userId };
  const belongs = (job: RepositoryCloneView) =>
    job.provider === provider && job.connectionId === authority.connectionId;
  const denied = () =>
    new ConnectorInvokeError('repository_access_denied', '克隆任务不存在或不可访问。');
  const owned = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && 'code' in error && error.code === 'project_denied')
        throw denied();
      throw new ConnectorInvokeError(
        'repository_clone_unavailable',
        '暂时无法确认克隆状态，请查询原任务，不要重新克隆。'
      );
    }
  };
  const read = async (id: string) => {
    await validate();
    const job = await owned(() => jobs.get(actor, id));
    if (!belongs(job)) throw denied();
    await validate();
    return job;
  };
  if (operation === 'review-clone-recovery' || operation === 'recover-clone') {
    const parsed = (
      operation === 'recover-clone' ? repositoryCloneRecoverSchema : repositoryCloneLookupSchema
    ).safeParse(input);
    if (!parsed.success)
      throw new ConnectorInvokeError(
        'repository_invalid_input',
        '请重新核对下载内容并明确确认恢复。'
      );
    if (!jobs.reviewRecovery || !jobs.recover)
      throw new ConnectorInvokeError('repository_unavailable', '当前宿主未提供下载恢复能力。');
    await read(parsed.data.jobId);
    // Cancellation of this invocation also fences the host's final publication.
    const recoveryAuthority = { ...authority, lifetime: signal };
    try {
      if (operation === 'review-clone-recovery')
        return { recovery: await jobs.reviewRecovery(parsed.data.jobId, recoveryAuthority) };
      const request = repositoryCloneRecoverSchema.parse(input);
      return repositoryCloneResult(
        await jobs.recover(request.jobId, request.expectedRevision, recoveryAuthority)
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'project_conflict')
        throw new ConnectorInvokeError('repository_recovery_changed', error.message);
      if (error instanceof Error && 'code' in error && error.code === 'project_busy')
        throw new ConnectorInvokeError('repository_recovery_busy', error.message);
      return owned(() => Promise.reject(error));
    }
  }
  if (operation === 'clone-jobs') {
    if (Object.keys(input).length)
      throw new ConnectorInvokeError(
        'repository_invalid_input',
        '克隆任务列表不接受筛选身份或路径。'
      );
    await validate();
    const clones = (await owned(() => jobs.list(actor))).filter(belongs);
    await validate();
    return { clones, recentAccountLimit: 50 };
  }
  if (operation === 'cancel-clone') {
    const parsed = repositoryCloneLookupSchema.safeParse(input);
    if (!parsed.success)
      throw new ConnectorInvokeError('repository_invalid_input', '请提供有效的克隆任务 ID。');
    await read(parsed.data.jobId);
    const clone = await owned(() => jobs.cancel(actor, parsed.data.jobId));
    if (!belongs(clone)) throw denied();
    await validate();
    return repositoryCloneResult(clone);
  }
  const parsed = operation === 'clone-status' ? repositoryCloneStatusSchema.safeParse(input) : null;
  if (!parsed?.success)
    throw new ConnectorInvokeError('repository_invalid_input', '请检查克隆任务 ID 和等待时间。');
  const deadline = performance.now() + parsed.data.waitMs;
  let clone = await read(parsed.data.jobId);
  while (repositoryCloneResult(clone).pending && performance.now() < deadline) {
    await delay(Math.min(1000, deadline - performance.now()), undefined, { signal });
    clone = await read(parsed.data.jobId);
  }
  return repositoryCloneResult(clone);
}
