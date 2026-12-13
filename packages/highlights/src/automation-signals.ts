import type { AutomationSignalReader, OwnerSignalSource } from '@keeco/contracts';

export function highlightAutomationSignals(
  read: AutomationSignalReader,
  _dialect: 'pg' | 'sqlite'
): Record<string, OwnerSignalSource> {
  const decision = {
    kind: 'h.type',
    sourceKind: 'h.source_kind',
    sourceId: 'h.source_id',
    actor: 'h.actor_kind',
    title: 'h.title',
    revision: 'h.revision',
    status: 'h.status',
    updated: 'h.updated_at'
  };
  return {
    // A decision cites a Session item that another member may have written.
    'highlights.decision-change@1': {
      trust: 'member',
      read: async ({ tenantId, userId }) => {
        const rows = await read(
          `SELECT h.id,${decision.status} AS status,${decision.revision} AS revision,
          ${decision.title} AS title,s.id AS session_id,i.revision AS source_revision
        FROM highlights h JOIN session_items i ON ${decision.sourceKind}='session_item' AND i.id=${decision.sourceId} AND i.tenant_id=h.tenant_id
        JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id
        JOIN session_memberships m ON m.tenant_id=s.tenant_id AND m.session_id=s.id
          AND m.principal_type='human' AND m.principal_id=$2 AND m.status='active'
        WHERE s.tenant_id=$1 AND s.lifecycle<>'tombstoned' AND ${decision.kind}='decision'
          AND ${decision.actor}='human' AND h.actor_id=$2
          AND (i.audience='members' OR m.role='owner' OR (m.role='editor' AND i.audience='editors'))
          AND (m.history_grant=TRUE OR CAST(COALESCE(i.payload->>'sourceInputSeq',i.payload->>'inputSeq') AS BIGINT)
            >=COALESCE(m.history_from_input_seq,s.next_input_seq))
        ORDER BY ${decision.updated} DESC,h.id DESC LIMIT 200`,
          [tenantId, userId]
        );
        return rows.map((row) => ({
          ...row,
          link: '/session/' + encodeURIComponent(String(row.session_id))
        }));
      }
    }
  };
}
