import type { Pool } from 'pg';
import type { RequestFact, SessionMonitorRequests } from './management-session-queries.js';

// Gateway request IDs and their recovery attempts are protocol identifiers. Bind them
// through the recorded model attempt within the same enterprise and workspace.
const ASSOCIATED_REQUESTS = `SELECT DISTINCT r.session_id, t.request_id
  FROM (
    SELECT request_id,COALESCE(request_snapshot->>'logicalRequestId',request_id) AS logical_id FROM request_traces WHERE tenant_id=$1
    UNION ALL SELECT request_id,COALESCE(logical_request_id,request_id) AS logical_id FROM trace_archive_ledger WHERE tenant_id=$1
  ) t
  JOIN agent_call_correlations c ON c.attempt_id=split_part(t.logical_id,':',2) AND c.kind='model'
  JOIN agent_runs r ON r.id=c.run_id AND r.tenant_id=$1 AND r.workspace_id=$2
  WHERE t.logical_id ~ '^attempt:[^:]+(:recovery:[1-9][0-9]*)?$'`;

/** The Web gateway's request traces, hot and archived, for the session monitor. */
export function gatewaySessionRequests(pool: Pool): SessionMonitorRequests {
  return {
    async sessionsFor(tenantId, workspaceId, requestId) {
      const { rows } = await pool.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM (${ASSOCIATED_REQUESTS}) a WHERE a.request_id=$3`,
        [tenantId, workspaceId, requestId]
      );
      return rows.map((row) => row.session_id);
    },
    async counts(tenantId, workspaceId, sessionIds) {
      const { rows } = await pool.query<{ session_id: string; count: number }>(
        `SELECT session_id, count(*)::int AS count FROM (${ASSOCIATED_REQUESTS}) a
         WHERE a.session_id=ANY($3::text[]) GROUP BY session_id`,
        [tenantId, workspaceId, sessionIds]
      );
      return new Map(rows.map((row) => [row.session_id, row.count]));
    },
    async facts(tenantId, sessionId, seqs) {
      const { rows } = await pool.query<{ seq: string; requestFacts: RequestFact[] }>(
        `SELECT e.seq::text, ARRAY(
          SELECT DISTINCT ON (t.request_id) jsonb_build_object('id',t.request_id,'model',t.model,'status',t.status,'input',t.input,'output',t.output) FROM agent_runs r
          JOIN agent_call_correlations c ON c.run_id=r.id AND c.kind='model'
          CROSS JOIN LATERAL (
            SELECT request_id,COALESCE(request_snapshot->>'logicalRequestId',request_id) AS logical_id,model_name AS model,status,
              CASE WHEN response_snapshot->>'usageReported'='true' OR prompt_tokens>0 THEN prompt_tokens END AS input,
              CASE WHEN response_snapshot->>'usageReported'='true' OR completion_tokens>0 THEN completion_tokens END AS output,0 AS priority
              FROM request_traces WHERE tenant_id=r.tenant_id
            UNION ALL SELECT request_id,COALESCE(logical_request_id,request_id),NULL,status,NULLIF(prompt_tokens,0),NULLIF(completion_tokens,0),1
              FROM trace_archive_ledger WHERE tenant_id=r.tenant_id
          ) t
          WHERE e.type='call.updated' AND e.payload->>'kind'='model'
            AND r.session_id=e.session_id AND r.tenant_id=$1 AND r.id=e.source_id AND c.call_id=e.payload->>'callId'
            AND (t.logical_id='attempt:'||c.attempt_id OR
              (starts_with(t.logical_id,'attempt:'||c.attempt_id||':recovery:') AND substring(t.logical_id FROM length('attempt:'||c.attempt_id||':recovery:') + 1) ~ '^[1-9][0-9]*$'))
          ORDER BY t.request_id,t.priority
        ) AS "requestFacts" FROM session_events e WHERE e.session_id=$2 AND e.seq=ANY($3::bigint[])`,
        [tenantId, sessionId, seqs]
      );
      return new Map(rows.map((row) => [Number(row.seq), row.requestFacts]));
    }
  };
}
