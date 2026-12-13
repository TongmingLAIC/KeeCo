import type { ResourceIdentity, ResourceIdentitySource } from '@keeco/identity';
import type { StorageEngine } from '@keeco/storage';
import { isDeepStrictEqual } from 'node:util';
import type { AgentContextContributor } from '@keeco/agent-context';
import {
  projectTaskContinuation,
  type AgentReferenceRequest,
  type RunStore,
  type WorkingRunIdentity,
  type RunWorkingSnapshot
} from '@keeco/agent-runtime';

export interface TaskContinuationAccess {
  /** Destination audience and source visibility, independent of task lineage. */
  resolveOwner(run: WorkingRunIdentity): Promise<string | null>;
}
type Source = Pick<RunStore, 'getWorkingIdentity' | 'getWorkingSnapshot' | 'revalidateSessionRun'>;
/** The identity directory's current account and members for a principal. */
export type ResourceIdentityReader = (
  source: ResourceIdentitySource
) => Promise<ResourceIdentity | null>;

/** First personal closure: automation provenance is retained, and only sealed mainline continuations qualify. */
export class SqlPersonalTaskContinuationAccess implements TaskContinuationAccess {
  constructor(
    private readonly engine: StorageEngine,
    private readonly readIdentity: ResourceIdentityReader
  ) {}
  async resolveOwner(run: WorkingRunIdentity) {
    const principal = run.input.principal;
    const context = run.input.sessionContext;
    if (
      !principal ||
      principal.subject.kind !== 'user' ||
      principal.delegatedBy ||
      run.input.context ||
      !context ||
      context.parentRunId ||
      !['http-session', 'ws-session', 'automation'].includes(principal.source) ||
      !Number.isSafeInteger(context.sourceInputSeq) ||
      context.sourceInputSeq < 0
    )
      return null;
    // Scheduled tasks now enter Session too. An initial automation run may
    // contribute only when the trusted entry's durable input actually owns it.
    if (principal.source === 'automation' && !context.continuationRunId) {
      const admitted = await this.engine.query(
        `SELECT 1 AS admitted FROM session_inputs WHERE tenant_id=? AND session_id=?
         AND actor_type='service' AND actor_id='execution-entry' AND claimed_by_run=?`,
        [run.tenantId, context.sessionId, run.id]
      );
      if (admitted.rows.length !== 1) return null;
    }
    const identity = await this.readIdentity(
      principal.accountAuthentication
        ? { account: principal.accountAuthentication }
        : { user: { id: principal.subject.id, tenantId: principal.tenantId } }
    );
    if (
      !identity?.personal ||
      !identity.members.some(
        (member) => member.id === principal.subject.id && member.tenant_id === run.tenantId
      )
    )
      return null;
    const result = await this.engine.query(
      `SELECT a.id AS account_id FROM identity_accounts a
       JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
       JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
       JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active' AND NOT t.sso_required
       JOIN sessions s ON s.id=? AND s.tenant_id=t.id AND s.workspace_id=?
         AND s.owner_type='human' AND s.owner_id=u.id AND s.lifecycle='open'
       WHERE a.status='active' AND a.id=? AND t.id=? AND u.id=?
       AND EXISTS (SELECT 1 FROM session_memberships sm WHERE sm.session_id=s.id AND sm.tenant_id=t.id
         AND sm.principal_type='human' AND sm.principal_id=u.id AND sm.role='owner' AND sm.status='active'
         AND (sm.history_grant OR COALESCE(sm.history_from_input_seq,s.next_input_seq)<=?))
       AND NOT EXISTS (SELECT 1 FROM session_memberships sm WHERE sm.session_id=s.id AND sm.status='active'
         AND (sm.principal_type<>'human' OR sm.principal_id<>u.id))`,
      [
        context.sessionId,
        run.workspaceId,
        identity.accountId,
        run.tenantId,
        principal.subject.id,
        context.sourceInputSeq
      ]
    );
    return result.rows.length === 1 ? String(result.rows[0]!['account_id']) : null;
  }
}

export function taskContinuationContributor(options: {
  source: Source;
  access: TaskContinuationAccess;
}): AgentContextContributor {
  const read = async (request: AgentReferenceRequest) => {
    if (!request.principal) return null;
    const { source, access } = options;
    if (!source.getWorkingIdentity || !source.getWorkingSnapshot)
      throw new Error('task_continuation_source_unavailable');
    const destination = await source.getWorkingIdentity(request.runId);
    const context = destination?.input.sessionContext;
    if (!context?.continuationRunId) return null;
    const assertRun = async (run: WorkingRunIdentity | null) => {
      request.signal?.throwIfAborted();
      if (
        !run ||
        !run.input.principal ||
        !isDeepStrictEqual(run.input.principal, run.binding?.principal) ||
        run.tenantId !== request.scope?.tenantId ||
        run.workspaceId !== request.scope?.workspaceId ||
        run.input.principal.tenantId !== run.tenantId ||
        run.input.principal.workspaceId !== run.workspaceId ||
        !isDeepStrictEqual(run.input.principal.subject, request.principal!.subject) ||
        run.input.sessionContext?.sessionId !== request.sessionId ||
        run.input.sessionContext?.parentRunId ||
        !Number.isSafeInteger(run.input.sessionContext?.sourceInputSeq) ||
        run.input.sessionContext!.sourceInputSeq < 0 ||
        run.input.context ||
        !['legacy', 'harness'].includes(run.executionKind ?? 'legacy') ||
        !(await source.revalidateSessionRun?.(run.id))?.ok
      )
        throw new Error('task_continuation_access_denied');
      return run;
    };
    await assertRun(destination);
    if (
      !destination ||
      destination.id !== request.runId ||
      destination.status !== 'running' ||
      !isDeepStrictEqual(destination.input.principal, request.principal) ||
      !isDeepStrictEqual(destination.input.context, request.reference)
    )
      throw new Error('task_continuation_access_denied');
    const owner = await access.resolveOwner(destination);
    if (!owner) return null; // Enterprise/shared destinations retain their existing full context.
    const snapshots: RunWorkingSnapshot[] = [];
    const seen = new Set([destination.id]);
    let child = destination;
    for (;;) {
      const id = child.input.sessionContext?.continuationRunId;
      if (!id) break;
      if (typeof id !== 'string' || !id.trim() || seen.has(id))
        throw new Error('task_continuation_lineage_invalid');
      seen.add(id);
      const run = await assertRun(await source.getWorkingIdentity(id));
      const prior = run.input.sessionContext!;
      const next = child.input.sessionContext!;
      if (
        run.id !== id ||
        !['succeeded', 'failed', 'canceled'].includes(run.status) ||
        !Number.isSafeInteger(prior.answeringInputSeq) ||
        !Number.isSafeInteger(next.answeringInputSeq) ||
        prior.answeringInputSeq! >= next.answeringInputSeq! ||
        prior.answeringInputSeq! < 1 ||
        !Number.isSafeInteger(prior.sourceInputSeq) ||
        prior.sourceInputSeq < context.sourceInputSeq ||
        (await access.resolveOwner(run)) !== owner
      )
        throw new Error('task_continuation_access_denied');
      const snapshot = await source.getWorkingSnapshot(id);
      if (!snapshot || !isDeepStrictEqual(snapshot.run, run))
        throw new Error('task_continuation_changed');
      snapshots.push(snapshot);
      child = run;
    }
    // Final checks include call facts: a terminal Run can still gain a reconciled receipt.
    for (const snapshot of snapshots) {
      const fresh = await source.getWorkingSnapshot(snapshot.run.id);
      if (!fresh || !isDeepStrictEqual(fresh, snapshot))
        throw new Error('task_continuation_changed');
      await assertRun(fresh.run);
      if ((await access.resolveOwner(fresh.run)) !== owner)
        throw new Error('task_continuation_access_denied');
    }
    const after = await assertRun(await source.getWorkingIdentity(destination.id));
    if (!isDeepStrictEqual(after, destination) || (await access.resolveOwner(after)) !== owner)
      throw new Error('task_continuation_changed');
    request.signal?.throwIfAborted();
    return JSON.stringify(projectTaskContinuation(snapshots.reverse()));
  };
  return {
    id: 'keeco.task-continuation',
    version: '2',
    order: -210,
    contribute: read,
    async validate(request, content) {
      if (((await read(request)) ?? '') !== content) throw new Error('task_continuation_changed');
    }
  };
}
export function createTaskContinuationContributor(
  engine: StorageEngine,
  readIdentity: ResourceIdentityReader,
  source: Source
) {
  return taskContinuationContributor({
    source,
    access: new SqlPersonalTaskContinuationAccess(engine, readIdentity)
  });
}
