import type { MonitorCost, MonitorModelRequest } from '@keeco/contracts';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import { formatPicos } from '@keeco/usage/money';
import type { HostPrincipal } from '../host.js';

type Row = Record<string, EngineValue>;

export function monitorCost(row: Row): MonitorCost | undefined {
  if (!row.currency || (row.cost_decimal == null && row.cost_micros == null)) return;
  return {
    currency: String(row.currency),
    costDecimal:
      row.cost_decimal != null
        ? String(row.cost_decimal)
        : formatPicos(BigInt(String(row.cost_micros)) * 1_000_000n)
  };
}

function count(value: EngineValue | undefined) {
  if (value == null || value === '') return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function attachUsage(request: MonitorModelRequest, row: Row) {
  const cost = monitorCost(row);
  if (cost) request.costs = [cost];
  const reported = ['true', '1'].includes(String(row.reported));
  const input = count(row.meter_input ?? row.prompt_tokens);
  const output = count(row.meter_output ?? row.completion_tokens);
  if (input !== undefined && (reported || input > 0)) request.inputTokens = input;
  if (output !== undefined && (reported || output > 0)) request.outputTokens = output;
  const implicit = count(row.implicit);
  const explicit = count(row.explicit);
  const generic = count(row.cached);
  if (implicit !== undefined || explicit !== undefined) {
    const anthropic = String(row.protocol).startsWith('anthropic.');
    request.cachedTokens =
      (implicit ?? (anthropic ? 0 : generic) ?? 0) + (explicit ?? (anthropic ? generic : 0) ?? 0);
  } else if (generic !== undefined) request.cachedTokens = generic;
}

/** Only timeline-authorized attempts may be expanded. The gateway may make several
 * transmissions for one logical request, and a recovery keeps the same attempt. */
export async function readMonitorModels(
  engine: StorageEngine,
  actor: HostPrincipal,
  { attemptRuns, includeUsage }: { attemptRuns: ReadonlyMap<string, string>; includeUsage: boolean }
): Promise<Map<string, MonitorModelRequest[]>> {
  const groups = new Map<string, MonitorModelRequest[]>();
  if (
    !attemptRuns.size ||
    !actor.tenantId ||
    !actor.userId ||
    Boolean(actor.ownerId) === Boolean(actor.accountId) ||
    (actor.accountAuthentication && actor.accountAuthentication.accountId !== actor.accountId)
  )
    return groups;
  const local = !!actor.ownerId;
  if (local && !(await engine.describe('data_model_traces')).length) return groups;
  const archive = !local && (await engine.describe('trace_archive_ledger')).length > 0;
  const requested = Array.from(attemptRuns.keys(), (id) => 'attempt:' + id);
  const traces = local
    ? `SELECT request_id,COALESCE(NULLIF(TRIM(record->>'upstreamModel'),''),record->>'platformModel') AS model_name,
        record->>'status' AS status,
        record->>'startedAt' AS created_at,record->>'latencyMs' AS latency_ms,
        record->>'firstChunkLatencyMs' AS first_chunk_latency_ms,record->>'errorReason' AS error_reason,
        record->'requestSummary' AS req,record->'responseSummary' AS res
        ${includeUsage ? ",record->>'promptTokens' AS prompt_tokens,record->>'completionTokens' AS completion_tokens" : ''}
       FROM data_model_traces WHERE record->>'tenantId'=? AND record->>'userId'=?
        AND record->>'requestId'=request_id`
    : `SELECT request_id,COALESCE(NULLIF(TRIM(upstream_model),''),model_name) AS model_name,
        status,created_at,latency_ms,first_chunk_latency_ms,error_reason,
        request_snapshot AS req,response_snapshot AS res
        ${includeUsage ? ',prompt_tokens,completion_tokens' : ''}
       FROM request_traces WHERE tenant_id=? AND user_id=?`;
  const { rows } = await engine.query(
    `WITH traces AS (${traces}), scoped AS (
       SELECT request_id,model_name,status,created_at,latency_ms,first_chunk_latency_ms,error_reason,
         COALESCE(req->>'logicalRequestId',request_id) AS logical_id,
         req->>'runId' AS run_id,req->'invocation'->>'runId' AS invoked_run,
         req->'invocation'->>'attemptId' AS invoked_attempt, res->'timing' AS timing
         ${includeUsage ? ",prompt_tokens,completion_tokens,res->>'usageReported' AS reported" : ''}
       FROM traces WHERE COALESCE(req->>'operation','')<>'count_tokens'
       ${
         archive
           ? `UNION ALL SELECT request_id,NULL,status,created_at,latency_ms,NULL,NULL,
          COALESCE(logical_request_id,request_id),NULL,NULL,NULL,NULL
          ${includeUsage ? ',prompt_tokens,completion_tokens,NULL' : ''}
        FROM trace_archive_ledger WHERE tenant_id=? AND user_id=? AND source='hot'`
           : ''
       }
     )
     SELECT s.request_id,s.model_name,s.status,s.created_at,s.latency_ms,s.first_chunk_latency_ms,
       s.error_reason,s.logical_id,s.run_id,s.invoked_run,s.invoked_attempt,
       s.timing->>'firstChunkLatencyMs' AS chunk_ms,s.timing->>'firstReasoningLatencyMs' AS reasoning_ms,
       s.timing->>'firstTextLatencyMs' AS text_ms,s.timing->>'firstToolCallLatencyMs' AS tool_ms
       ${
         includeUsage
           ? `,s.prompt_tokens,s.completion_tokens,s.reported,
         u.prompt_tokens AS meter_input,u.completion_tokens AS meter_output,
         u.cost_decimal,CAST(u.cost_micros AS TEXT) AS cost_micros,u.currency,
         u.usage_detail->>'cacheReadTokens' AS cached,u.protocol,
         u.usage_detail->>'implicitCacheHitTokens' AS implicit,
         u.usage_detail->>'explicitCacheReadTokens' AS explicit`
           : ''
       }
     FROM scoped s
     ${
       includeUsage
         ? `LEFT JOIN usage_events u ON u.request_id=s.request_id AND u.tenant_id=?
       AND u.subject_user_id=? AND ${actor.accountId ? 'u.account_id=?' : 'u.account_id IS NULL'}
       AND COALESCE(u.logical_request_id,u.request_id)=s.logical_id AND u.error_code IS DISTINCT FROM 'usage_unavailable'`
         : ''
     }
     WHERE CASE WHEN s.logical_id LIKE 'attempt:%:recovery:%'
       THEN SUBSTR(s.logical_id,1,LENGTH(RTRIM(s.logical_id,'0123456789'))-LENGTH(':recovery:'))
       ELSE s.logical_id END IN (${requested.map(() => '?').join(',')})
     ORDER BY s.created_at,s.request_id`,
    [
      actor.tenantId,
      actor.userId,
      ...(archive ? [actor.tenantId, actor.userId] : []),
      ...(includeUsage
        ? [actor.tenantId, actor.userId, ...(actor.accountId ? [actor.accountId] : [])]
        : []),
      ...requested
    ]
  );
  for (const row of rows) {
    const match = /^attempt:([^:]+)(?::recovery:([1-9][0-9]*))?$/.exec(String(row.logical_id));
    const id = match?.[1];
    if (!id) continue;
    const run = attemptRuns.get(id);
    if (
      !run ||
      (row.run_id != null && row.run_id !== run) ||
      (row.invoked_run != null && row.invoked_run !== run) ||
      (row.invoked_attempt != null && row.invoked_attempt !== id)
    )
      continue;
    const started = Date.parse(String(row.created_at));
    const status = String(row.status);
    if (
      !Number.isFinite(started) ||
      !/^(started|succeeded|failed|truncated|cancelled|refused)$/.test(status)
    )
      continue;
    const request: MonitorModelRequest = {
      requestId: String(row.request_id),
      status,
      startedAt: new Date(started).toISOString(),
      ...(row.model_name ? { model: String(row.model_name) } : {}),
      ...(match?.[2] ? { recovery: true } : {})
    };
    const elapsed = count(row.latency_ms);
    if (status !== 'started' && elapsed !== undefined) request.elapsedMs = elapsed;
    // The old gateway stored 0 both before the stream opened and for missing deltas.
    const chunk = count(row.chunk_ms) ?? (count(row.first_chunk_latency_ms) || undefined);
    if (chunk !== undefined) request.firstChunkMs = chunk;
    const reasoning = count(row.reasoning_ms),
      text = count(row.text_ms),
      tool = count(row.tool_ms);
    if (reasoning !== undefined) request.firstReasoningMs = reasoning;
    if (text !== undefined) request.firstTextMs = text;
    if (tool !== undefined) request.firstToolMs = tool;
    if (typeof row.error_reason === 'string' && /^[a-z][a-z_0-9]{1,79}$/.test(row.error_reason))
      request.errorCode = row.error_reason;
    if (includeUsage && status !== 'started') attachUsage(request, row);
    const list = groups.get(id) ?? [];
    list.push(request);
    groups.set(id, list);
  }
  return groups;
}
