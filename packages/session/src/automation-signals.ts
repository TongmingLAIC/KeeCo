import type {
  AutomationSignalReader,
  OwnerAutomationSignal,
  OwnerSignalSource
} from '@keeco/contracts';
import { attentionSql } from './attention.js';

export function sessionAutomationSignals(
  read: AutomationSignalReader,
  dialect: 'pg' | 'sqlite'
): Record<string, OwnerSignalSource> {
  const member = `JOIN session_memberships m ON m.tenant_id=s.tenant_id AND m.session_id=s.id
    AND m.principal_type='human' AND m.principal_id=$2 AND m.status='active'`;
  const visibility = (field: string) => `(m.history_grant=TRUE OR
    ${field}>=COALESCE(m.history_from_input_seq,s.next_input_seq))`;
  const sourceInputSeq =
    "CAST(COALESCE(i.payload->>'sourceInputSeq',i.payload->>'inputSeq') AS BIGINT)";
  const ownerRead =
    (sql: string): OwnerAutomationSignal =>
    async (owner) => {
      const rows = await read(sql, [owner.tenantId, owner.userId]);
      return rows.map((row) => ({
        ...row,
        link: '/session/' + encodeURIComponent(String(row.session_id))
      }));
    };
  return {
    // A pending question can quote anything its run read.
    'sessions.waiting@1': {
      trust: 'member',
      read: ownerRead(`
      SELECT i.id,i.revision,i.kind,s.id AS session_id,s.title
      FROM session_items i JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id ${member}
      WHERE s.tenant_id=$1 AND s.lifecycle='open' AND m.role IN ('owner','editor')
        AND ${attentionSql(dialect, 'i')}
        AND (i.audience='members' OR m.role='owner' OR (m.role='editor' AND i.audience='editors'))
        AND ${visibility(sourceInputSeq)}
      ORDER BY i.updated_at DESC,i.id DESC LIMIT 200`)
    },
    'sessions.shared-activity@1': {
      trust: 'member',
      read: ownerRead(`
      SELECT i.id,i.input_seq,s.id AS session_id,s.title
      FROM session_inputs i JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id ${member}
      WHERE s.tenant_id=$1 AND s.lifecycle='open' AND i.actor_type='human' AND i.actor_id<>$2
        AND i.status NOT IN ('withdrawn','rejected','blocked','canceled') AND ${visibility('i.input_seq')}
        AND EXISTS (SELECT 1 FROM session_memberships other
          WHERE other.tenant_id=s.tenant_id AND other.session_id=s.id AND other.status='active'
            AND (other.principal_type<>'human' OR other.principal_id<>$2))
      ORDER BY i.created_at DESC,i.id DESC LIMIT 200`)
    },
    'sessions.goal-state@1': {
      trust: 'owner',
      read: (owner, now, view) =>
        ownerRead(`
      SELECT g.id,g.revision,g.status,g.objective,s.id AS session_id,s.title
      FROM session_goals g JOIN sessions s ON s.id=g.session_id AND s.tenant_id=g.tenant_id ${member}
      WHERE s.tenant_id=$1 AND s.lifecycle='open' AND g.status IN (${view === 'current' ? "'active','paused'" : "'complete','stopped','budget_exhausted'"})
        AND g.authorization->>'principalId'=$2
        AND ${visibility("CAST(g.authorization->>'sourceInputSeq' AS BIGINT)")}
      ORDER BY g.updated_at DESC,g.id DESC LIMIT 200`)(owner, now, view)
    }
  };
}
