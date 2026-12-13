import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { SessionDelivery } from '@keeco/session';

/** Same Session/resource facts as admission, held at each original metadata commit. */
export function localSessionDeliveryAccess(
  db: SqliteDatabase
): NonNullable<ConstructorParameters<typeof SessionDelivery>[0]['withAccess']> {
  return async ({ scope, actor, manifest, validate }, work) => {
    if (actor.type !== 'human') throw new Error('session_delivery_human_required');
    await validate();
    const facts = [
      {
        sql: "SELECT json_array(policy_revision,stop_epoch,lifecycle,dispatch_paused,owner_type,owner_id) AS fact FROM sessions WHERE tenant_id=? AND id=? AND lifecycle='open' AND dispatch_paused=0",
        params: [scope.tenantId, manifest.sessionId]
      },
      {
        sql: "SELECT json_array(policy_revision,role,status,history_from_input_seq) AS fact FROM session_memberships WHERE tenant_id=? AND session_id=? AND principal_type='human' AND principal_id=? AND status='active'",
        params: [scope.tenantId, manifest.sessionId, actor.id]
      },
      {
        sql: 'SELECT json_array(session_id,items,targets,approved_by,source_input_seq,answering_input_seq,execution_scope) AS fact FROM session_delivery_manifests WHERE tenant_id=? AND id=? AND execution_scope IS NULL',
        params: [scope.tenantId, manifest.manifestId]
      },
      ...manifest.items
        .filter((item) => item.resourceId.startsWith('document:'))
        .map((item) => ({
          sql: 'SELECT json_array(version,content_digest,format,source_name) AS fact FROM document_revisions WHERE tenant_id=? AND owner_user_id=? AND document_id=? AND version=?',
          params: [
            scope.tenantId,
            actor.id,
            item.resourceId.slice('document:'.length),
            Number(item.versionRef.slice(1))
          ]
        }))
    ];
    const guards: SqliteStatement[] = [];
    for (const fact of facts) {
      const rows = (await db.query(fact.sql, fact.params)).rows;
      if (rows.length !== 1 || typeof rows[0]?.fact !== 'string')
        throw new Error('session_delivery_proof_unavailable');
      guards.push({
        sql: `SELECT fact FROM (${fact.sql}) WHERE fact=?`,
        params: [...fact.params, rows[0].fact],
        expectRows: 1
      });
    }
    await validate();
    return db.withCommitGuard(guards, work);
  };
}
