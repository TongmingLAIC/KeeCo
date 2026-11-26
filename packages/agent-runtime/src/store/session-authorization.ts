import { companionBindingAllowed } from '@keeco/contracts';
import { discussionReviewGuard } from './discussion-review.js';
import { authorizeMeetingResearch } from './meeting-research-authorization.js';
import { releasedRunSql } from './queue-position.js';
import type { PoolClient } from 'pg';
import type { RunRecord } from '../domain/state.js';

/** The resource's tenant identifies the enterprise. A user's other memberships are unrelated. */
export async function sessionEnterpriseMember(
  database: Pick<PoolClient, 'query'>,
  tenantId: string,
  principal: NonNullable<RunRecord['input']['principal']>,
  legacyRunId?: string
) {
  const result = await database.query<{ account_id: string; linked_at: string }>(
    `SELECT m.account_id, EXTRACT(EPOCH FROM m.linked_at)::text AS linked_at
       FROM identity_account_memberships m
       JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
       JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
       JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active'
       WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.status='linked'
         AND ($3::text IS NULL OR (m.account_id=$3 AND NOT t.sso_required))
         AND ($4::text IS NULL OR m.linked_at <= (SELECT created_at FROM agent_runs WHERE id=$4))`,
    [
      tenantId,
      principal.subject.id,
      principal.accountAuthentication?.accountId ?? null,
      legacyRunId ?? null
    ]
  );
  const member = result.rows[0];
  return member && { accountId: member.account_id, linkedAt: member.linked_at };
}

/** Shared by both execution paths; Session permission is not a model grant. */
export async function revalidateSessionRun(
  database: Pick<PoolClient, 'query'>,
  runId: string,
  expectedSessionId?: string
): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
  const result = await database.query<{
    id: string;
    tenant_id: string;
    workspace_id: string;
    session_id: string | null;
    stop_epoch: string | null;
    run_role: string | null;
    idempotency_key: string;
    input: RunRecord['input'];
    binding: RunRecord['binding'];
    h2h: boolean;
    enterprise: boolean;
  }>(
    `SELECT id, tenant_id, workspace_id, to_jsonb(r)->>'session_id' AS session_id,
      to_jsonb(r)->>'session_stop_epoch' AS stop_epoch,
      to_jsonb(r)->>'run_role' AS run_role, idempotency_key, input, binding,
      EXISTS(SELECT 1 FROM identity_tenants t WHERE t.id=r.tenant_id AND t.kind IN ('organization','team')) AS enterprise,
      EXISTS(SELECT 1 FROM session_aliases a WHERE a.session_id=r.session_id AND a.source_kind='personal-companion') AS h2h
      FROM agent_runs r WHERE id=$1`,
    [runId]
  );
  const run = result.rows[0];
  const denied = (reason: string) => ({
    ok: false as const,
    reason,
    message: '会话执行授权已失效，已停止继续派发。'
  });
  if (!run) return denied('run_missing');
  if (expectedSessionId !== undefined && run.session_id !== expectedSessionId)
    return denied('session_binding_mismatch');
  // Non-Session business runs keep their existing binding policy.
  if (!run.session_id) return { ok: true };
  if (run.h2h) {
    const facts = (
      await database.query(
        `SELECT i.authority_ceiling,c.settings,COALESCE(c.execution_revision,c.revision) AS revision,a.source_id AS account_id FROM session_aliases a JOIN session_inputs i ON i.session_id=a.session_id AND i.input_seq=$1 LEFT JOIN companion_settings c ON c.account_id=a.source_id WHERE a.session_id=$2 AND a.source_kind='personal-companion'`,
        [
          run.input.sessionContext?.answeringInputSeq ??
            run.input.sessionContext?.sourceInputSeq ??
            -1,
          run.session_id
        ]
      )
    ).rows[0];
    if (!companionBindingAllowed(run.binding, facts)) return denied('companion_policy_changed');
  }
  const principal = run.input.principal;
  const context = run.input.sessionContext;
  if (
    !principal ||
    principal.tenantId !== run.tenant_id ||
    principal.workspaceId !== run.workspace_id ||
    !context ||
    context.sessionId !== run.session_id ||
    !Number.isSafeInteger(context.sourceInputSeq) ||
    context.sourceInputSeq < 0
  )
    return denied('session_authorization_missing');
  const sealed = run.input.enterpriseMembership;
  if ((run.enterprise || sealed) && principal.subject.kind === 'user') {
    const member =
      run.enterprise &&
      (await sessionEnterpriseMember(
        database,
        run.tenant_id,
        principal,
        sealed ? undefined : runId
      ));
    if (
      !member ||
      (sealed && (sealed.accountId !== member.accountId || sealed.linkedAt !== member.linkedAt))
    )
      return denied('enterprise_membership_revoked');
  }
  const membership = await database.query(
    `SELECT 1 FROM sessions s JOIN session_memberships m
       ON m.session_id=s.id AND m.tenant_id=s.tenant_id
     WHERE s.id=$1 AND s.tenant_id=$2 AND s.lifecycle='open'
       -- A message the user sent now stays authorized while its queue is held,
       -- and so does a child Run descending from it.
       AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '$7')})
       AND s.stop_epoch=$3
       AND m.principal_type=$4 AND m.principal_id=$5 AND m.status='active'
       AND m.role IN ('owner','editor')
       AND (m.history_grant OR COALESCE(m.history_from_input_seq,s.next_input_seq)<=$6)`,
    [
      run.session_id,
      run.tenant_id,
      run.stop_epoch,
      principal.subject.kind === 'user' ? 'human' : 'service',
      principal.subject.id,
      context.sourceInputSeq,
      runId
    ]
  );
  if (!membership.rowCount) return denied('session_authorization_revoked');
  const review = discussionReviewGuard(
    'pg',
    run.tenant_id,
    run.session_id,
    principal,
    run.binding,
    run.idempotency_key,
    context
  );
  if (review && !(await database.query(review.sql, review.params)).rowCount)
    return denied('discussion_reference_changed');
  if (
    !(await authorizeMeetingResearch(
      async (sql, values) => {
        let i = 0;
        return (
          await database.query(
            sql.replace(/\?/g, () => '$' + ++i),
            values
          )
        ).rows;
      },
      run.session_id,
      context.answeringInputSeq ?? context.sourceInputSeq,
      context.executionOptions?.taskMode
    ))
  )
    return denied('meeting_research_source_changed');
  const peer = await database.query<{ binding: unknown }>(
    `SELECT i.authority_ceiling->'peerAccess' AS binding
       FROM session_inputs i WHERE i.session_id=$1 AND i.tenant_id=$2 AND i.input_seq=$3
       AND i.authority_ceiling->'peerAccess' IS NOT NULL`,
    [run.session_id, run.tenant_id, context.sourceInputSeq]
  );
  if (peer.rows.length) {
    const permission = await database.query<{ permitted: boolean }>(
      "SELECT keeco_peer_session_allowed($1::jsonb) AND $1::jsonb->>'sessionId'=$2 AS permitted",
      [peer.rows[0]!.binding, run.session_id]
    );
    if (permission.rows[0]?.permitted !== true) return denied('peer_session_authorization_revoked');
  }
  if (run.run_role === 'child') {
    const delegation = await database.query(
      `SELECT 1 FROM session_delegations d WHERE d.session_id=$1 AND d.tenant_id=$2
       AND (d.child_run_id=$3 OR ($4='delegation:' || d.id AND d.child_run_id IS NULL))
       AND d.state IN ('pending','dispatched','waiting_question','awaiting_resolution')`,
      [run.session_id, run.tenant_id, runId, run.idempotency_key]
    );
    if (!delegation.rowCount) return denied('delegation_authorization_revoked');
  }
  return { ok: true };
}
