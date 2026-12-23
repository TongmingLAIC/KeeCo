import type { Pool } from 'pg';
import { localizedText, type AssetText, type SessionItemView } from '@keeco/contracts';
import type { SessionTenantScope } from '@keeco/session';
import type { SqlAgentPlatformStore } from '@keeco/agent-platform';
import type { RunRecord } from '@keeco/agent-runtime';
import { hydrateSessionItems, type HydrationSources } from '@keeco/execution-plane';
export { hydrateSessionItems } from '@keeco/execution-plane';

type MessageRun = NonNullable<Awaited<ReturnType<HydrationSources['runs']['getRun']>>>;
type NativeMessageCall = Awaited<
  ReturnType<HydrationSources['ledger']['loadCorrelations']>
>[number];
type LegacyMessageCall = Awaited<ReturnType<HydrationSources['runs']['listCalls']>>[number];

/** Resolve the public name of the revision that executed, including after a later rename. */
export async function localSessionAgentProfile(
  run: Pick<RunRecord, 'tenantId'> & {
    binding: Pick<NonNullable<RunRecord['binding']>, 'agent'> | null;
  },
  store?: Pick<SqlAgentPlatformStore, 'getRevision'>
) {
  const agent = run.binding?.agent;
  if (!agent) return null;
  const revision = await store?.getRevision(run.tenantId, agent.revisionId);
  const name =
    revision?.tenantId === run.tenantId &&
    revision.agentId === agent.agentId &&
    revision.id === agent.revisionId &&
    revision.revisionDigest === agent.revisionDigest
      ? localizedText(revision.canonicalSpec.metadata.name)
      : '';
  return { agentId: agent.agentId, revisionId: agent.revisionId, name: name || '智能体' };
}

/** Read this page's receipts and the sealed agent's public name, never model
 * prompts or full bindings. Every batch is fenced by tenant and session. */
export async function hydratePgSessionItems(
  pool: Pool,
  scope: SessionTenantScope,
  items: SessionItemView[],
  sources: Pick<HydrationSources, 'admission' | 'resources' | 'questions' | 'senderDevice'>
): Promise<SessionItemView[]> {
  const requested = items.flatMap((item) => {
    const payload = item.payload as Record<string, unknown> | null;
    return typeof payload?.['runId'] === 'string'
      ? [
          {
            runId: payload.runId,
            sessionId: item.sessionId,
            callId: payload.callId ?? null,
            legacySettlement:
              item.kind === 'agent_message' &&
              item.itemId === 'run:' + payload.runId &&
              payload.lastEventType === 'run.settled' &&
              payload.status === 'succeeded' &&
              !payload.resultItemId
          }
        ]
      : [];
  });
  if (!requested.length)
    return hydrateSessionItems(scope, items, {
      ...sources,
      runs: { getRun: async () => null, listCalls: async () => [] },
      ledger: { loadCorrelations: async () => [] },
      runBelongsToSession: async () => false
    });
  const page = `jsonb_to_recordset($2::jsonb) q("runId" text, "sessionId" text, "callId" text, "legacySettlement" boolean)`;
  const sameSession = `q."runId"=r.id AND (r.session_id=q."sessionId" OR r.input#>>'{sessionContext,sessionId}'=q."sessionId")`;
  const bound = `r.tenant_id=$1 AND EXISTS (SELECT 1 FROM ${page} WHERE ${sameSession}`;
  const args = [scope.tenantId, JSON.stringify(requested)];
  const [runs, native, legacy] = await Promise.all([
    pool.query<
      Omit<MessageRun, 'agentProfile'> & {
        sessionId: string | null;
        agentProfile: { agentId: string; revisionId?: string; name: AssetText | null } | null;
      }
    >(
      `SELECT r.id, r.tenant_id AS "tenantId", r.session_id AS "sessionId", r.run_role AS "runRole", r.output, r.status, r.failure,
       jsonb_build_object(
         'graph', r.binding->'graph' IS NOT NULL AND r.binding->'graph' <> 'null'::jsonb,
         'principal', jsonb_build_object('source', r.binding#>>'{principal,source}')
       ) AS binding,
       CASE WHEN r.binding#>>'{agent,agentId}' IS NOT NULL THEN jsonb_build_object(
         'agentId', r.binding#>>'{agent,agentId}',
         'revisionId', r.binding#>>'{agent,revisionId}',
         'name', a.canonical_spec#>'{metadata,name}'
       ) ELSE NULL END AS "agentProfile",
       jsonb_build_object('sessionContext', jsonb_build_object('sessionId', r.input#>>'{sessionContext,sessionId}')) AS input
       FROM agent_runs r LEFT JOIN agent_revisions a
         ON a.id=r.binding#>>'{agent,revisionId}' AND a.tenant_id=r.tenant_id
         AND a.agent_id=r.binding#>>'{agent,agentId}'
         AND a.revision_digest=r.binding#>>'{agent,revisionDigest}'
       WHERE ${bound})`,
      args
    ),
    pool.query<NativeMessageCall & { runId: string }>(
      `SELECT c.run_id AS "runId", c.call_id AS "callId", c.kind, c.dispatch_state AS "dispatchState", c.receipt,
        CASE WHEN c.kind = 'model' THEN c.request_purpose END AS "requestPurpose",
        jsonb_build_object(
          'executionPin', c.intent->'executionPin',
          'applicationDeclaration', c.intent->'applicationDeclaration',
          'notDispatched', c.intent->'notDispatched'
        ) AS intent
       FROM agent_call_correlations c WHERE (c.run_id, c.call_id) IN (
         SELECT r.id, unnest(ARRAY[m.call_id, CASE WHEN m.kind='model' THEN
           m.receipt#>>'{result,continuedFromCallId}' END] || ARRAY(
             SELECT jsonb_array_elements_text(CASE
               WHEN jsonb_typeof(m.receipt#>'{result,continuedFromCallIds}')='array'
               THEN m.receipt#>'{result,continuedFromCallIds}' ELSE '[]'::jsonb END)))
         FROM ${page} JOIN agent_runs r ON ${sameSession}
         JOIN agent_call_correlations m ON m.run_id=r.id AND m.call_id=q."callId"
         WHERE r.tenant_id=$1)
       ORDER BY c.intent_recorded_at, c.call_id`,
      args
    ),
    pool.query<LegacyMessageCall & { runId: string }>(
      `SELECT c.run_id AS "runId", c.id, c.kind, c.status, c.result, c.error, c.idempotency_key AS "idempotencyKey"
       FROM agent_calls c WHERE (c.run_id, c.id) IN (
         SELECT r.id, unnest(ARRAY[m.id, CASE WHEN m.kind='model' THEN
           m.result->>'continuedFromCallId' END])
         FROM ${page} JOIN agent_runs r ON ${sameSession}
         JOIN agent_calls m ON m.run_id=r.id AND m.id=COALESCE(q."callId", CASE WHEN q."legacySettlement" THEN (
           SELECT last_call.id FROM agent_calls last_call WHERE last_call.run_id=r.id
           ORDER BY last_call.created_at DESC, last_call.id DESC LIMIT 1) END)
         WHERE r.tenant_id=$1)
       ORDER BY c.created_at, c.id`,
      args
    )
  ]);
  return hydrateSessionItems(scope, items, {
    ...sources,
    runs: {
      getRun: async (id) => {
        const run = runs.rows.find((row) => row.id === id);
        if (!run) return null;
        return {
          ...run,
          agentProfile: run.agentProfile
            ? {
                ...run.agentProfile,
                name: localizedText(run.agentProfile.name ?? undefined) || '智能体'
              }
            : null
        };
      },
      listCalls: async (id) => legacy.rows.filter((call) => call.runId === id)
    },
    ledger: { loadCorrelations: async (id) => native.rows.filter((call) => call.runId === id) },
    runBelongsToSession: async (id, sessionId) =>
      runs.rows.some((run) => run.id === id && run.sessionId === sessionId)
  });
}
