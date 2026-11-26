import type { TaskEvidenceQuery } from './session-task-lineage.js';

type Owner = { id: string; tenantId: string };
export interface TaskDelegationView {
  id: string;
  capability: string;
  scopeKind: 'folder-read' | 'consultation' | 'operation';
  runId: string;
  sessionId: string | null;
  sourceCallId: string;
  revokedAt: string | null;
  expiresAt: string | null;
  status: string;
}

/** Owner-facing management of task grants without a document-specific resource key. */
export class TaskDelegationManagement {
  constructor(
    private readonly query: TaskEvidenceQuery,
    private readonly sqlite = false
  ) {}

  private ownerPredicate() {
    const subject = this.sqlite
      ? "json_extract(r.input,'$.principal.subject.id')"
      : "r.input#>>'{principal,subject,id}'";
    const kind = this.sqlite
      ? "json_extract(r.input,'$.principal.subject.kind')"
      : "r.input#>>'{principal,subject,kind}'";
    return `r.tenant_id=$1 AND ${subject}=$2 AND ${kind}='user'`;
  }

  async list(owners: Owner[], executor: string | null) {
    const result: TaskDelegationView[] = [];
    const session = this.sqlite
      ? "json_extract(r.input,'$.sessionContext.sessionId')"
      : "r.input#>>'{sessionContext,sessionId}'";
    for (const owner of owners) {
      const { rows } = await this.query(
        `SELECT d.id,d.capability,d.run_id,d.scope,d.source_call_id,r.status,${session} AS session_id
         FROM capability_task_delegations d JOIN agent_runs r ON r.id=d.run_id
         WHERE ${this.ownerPredicate()} AND d.resource_key='' AND (CAST($3 AS TEXT) IS NULL OR d.executor_key=$3)
         ORDER BY d.created_at DESC LIMIT 500`,
        [owner.tenantId, owner.id, executor]
      );
      for (const row of rows) {
        const scope = typeof row.scope === 'string' ? JSON.parse(row.scope) : row.scope;
        if (scope.officeTask) continue;
        result.push({
          id: String(row.id),
          capability: String(row.capability),
          scopeKind: scope.taskRead
            ? 'folder-read'
            : scope.recipient
              ? 'consultation'
              : 'operation',
          runId: String(row.run_id),
          sessionId: typeof row.session_id === 'string' ? row.session_id : null,
          sourceCallId: String(row.source_call_id),
          status: String(row.status),
          revokedAt: scope.revokedAt ?? null,
          expiresAt: scope.taskRead?.expiresAt ?? scope.recipient?.expiresAt ?? null
        });
      }
    }
    return result;
  }

  async revoke(owners: Owner[], id: string, sourceCallId: string) {
    const updated = this.sqlite
      ? "json_set(scope,'$.revokedAt',$5)"
      : "jsonb_set(scope,'{revokedAt}',to_jsonb(CAST($5 AS TEXT)))";
    const revoked = this.sqlite ? "json_extract(scope,'$.revokedAt')" : "scope->>'revokedAt'";
    const document = this.sqlite ? "json_extract(scope,'$.officeTask')" : "scope->'officeTask'";
    for (const owner of owners) {
      const { rows } = await this.query(
        `UPDATE capability_task_delegations SET scope=CASE WHEN ${revoked} IS NULL THEN ${updated} ELSE scope END
         WHERE id=$3 AND source_call_id=$4 AND resource_key='' AND ${document} IS NULL
         AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=capability_task_delegations.run_id AND ${this.ownerPredicate()})
         RETURNING id`,
        [owner.tenantId, owner.id, id, sourceCallId, new Date().toISOString()]
      );
      if (rows.length) return;
    }
    throw new Error('task_authorization_changed');
  }
}
