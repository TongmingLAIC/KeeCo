import { isPlanWorkTool } from '@keeco/agent-runtime';
import type { MonitorEffort } from '@keeco/contracts';
import { isMonitorResult, type MonitorRunRecord } from '@keeco/monitor';
import type { EngineValue, StorageEngine } from '@keeco/storage';
import type { HostPrincipal } from '../host.js';
import { decimalToPicos, formatPicos } from '@keeco/usage/money';
import { monitorCost } from './monitor-model.js';

type Row = Record<string, EngineValue>;
const marks = (count: number) => Array.from({ length: count }, () => '?').join(',');

const seal = (run: string) => [
  `COALESCE(${run}.input->'principal'->'localOwnerAuthentication'->>'ownerId','')`,
  `COALESCE(${run}.input->'principal'->'accountAuthentication'->>'accountId','')`,
  `COALESCE(${run}.input->'enterpriseMembership'->>'accountId','')`,
  `COALESCE(${run}.input->'enterpriseMembership'->>'linkedAt','')`
];

// Ordinary later turns also use the continuation role. Only a sealed predecessor
// inside the same session, history window and ownership grant joins this task.
const family = (roots: number) => `
  admitted(id,history_start) AS (
    VALUES ${Array.from({ length: roots }, () => '(CAST(? AS TEXT),CAST(? AS BIGINT))').join(',')}
  ), family(root_id,id,session_id,history_start,owner_id,account_id,member_id,member_since) AS (
    SELECT r.id,r.id,r.session_id,a.history_start,${seal('r')} FROM agent_runs r JOIN admitted a ON a.id=r.id
    UNION
    SELECT f.root_id,d.id,d.session_id,f.history_start,${seal('d')} FROM family f JOIN agent_runs d
      ON ((d.parent_run_id=f.id AND d.run_role='child') OR
          (d.run_role='continuation' AND d.input->'sessionContext'->>'continuationRunId'=f.id))
     AND d.session_id=f.session_id AND (f.history_start=0 OR d.source_input_seq>=f.history_start)
     AND d.tenant_id=? AND d.workspace_id=? AND d.principal_subject_kind='user'
     AND d.principal_subject_id=? AND (${seal('d')})=(f.owner_id,f.account_id,f.member_id,f.member_since)
  )`;

// A model intent can hold the whole conversation, so each one is read once: its purpose here,
// and its phase only without a success, which a request that never left cannot have.
// Arguments stay inside the engine, where a path only tells a working copy from a result.
const calls = `
  calls AS MATERIALIZED (
    SELECT f.root_id,c.run_id,c.call_id,c.attempt_id,c.kind,c.intent_recorded_at AS started_at,
      CASE WHEN c.kind='model' THEN COALESCE(c.request_purpose,'') END AS purpose,
      CASE WHEN c.kind='model' AND f.id=f.root_id THEN
        CAST(c.receipt->'result'->'contextStatistics'->'categories'->>'systemTools' AS BIGINT)
        +CAST(c.receipt->'result'->'contextStatistics'->'categories'->>'mcpTools' AS BIGINT) END AS bytes,
      COALESCE(c.pin_capability,c.provider_or_tool) AS capability,
      CASE WHEN c.kind='tool' THEN c.intent->>'activity' END AS activity,
      CASE WHEN c.kind='tool' THEN c.intent->>'sideEffect' END AS effect,
      CASE WHEN c.kind='tool' AND c.receipt_outcome='succeeded'
        AND COALESCE(CAST(c.receipt->'result'->'isError' AS TEXT),'false')<>'true' THEN 1 ELSE 0 END AS succeeded,
      CASE WHEN c.kind='tool' AND c.receipt->'result'->'verification'->>'outcome'='verified'
        THEN 1 ELSE 0 END AS verified,
      CASE WHEN c.kind='tool' THEN COALESCE(c.intent->'arguments'->>'path','') END AS path,
      CASE WHEN c.kind='tool' AND c.intent->'arguments'->>'content'='' THEN 1 ELSE 0 END AS blank
    FROM family f JOIN agent_call_correlations c ON c.run_id=f.id
    WHERE c.kind IN ('model','tool') AND c.provider_or_tool<>'bridge-settlement'
      AND c.dispatch_state NOT IN ('refused','superseded')
      AND CASE WHEN c.kind='tool' THEN COALESCE(CAST(c.intent->'notDispatched' AS TEXT),'false')<>'true'
        WHEN c.receipt_outcome='succeeded' THEN TRUE
        ELSE COALESCE(c.intent->'entry'->>'phase','')<>'prepared' END
  ), counted AS (
    SELECT sent.*,
      SUM(own) OVER (PARTITION BY root_id ORDER BY started_at,call_id ROWS UNBOUNDED PRECEDING) AS spent,
      ROW_NUMBER() OVER (PARTITION BY root_id,CASE WHEN tool_bytes IS NULL THEN 0 ELSE 1 END
        ORDER BY started_at,call_id) AS ordinal
    FROM (
      SELECT calls.*,CASE WHEN purpose='' THEN 1 ELSE 0 END AS own,
        CASE WHEN purpose='' THEN bytes END AS tool_bytes FROM calls
    ) sent
  ), models AS (
    SELECT root_id,SUM(own) AS requests,SUM(1-own) AS assists,
      MAX(CASE WHEN ordinal=1 THEN tool_bytes END) AS first_bytes,MAX(tool_bytes) AS peak_bytes
    FROM counted WHERE kind='model' GROUP BY root_id
  ), removed AS (
    SELECT run_id,path,MAX(started_at) AS removed_at FROM calls
     WHERE capability='workspace.files.remove_node' AND succeeded=1 GROUP BY run_id,path
  ), operations AS (
    SELECT root_id,capability,activity,effect,MAX(spent) AS spent_last,MAX(verified) AS verified,
      MIN(CASE WHEN lasting=1 THEN verified END) AS proven,
      MIN(CASE WHEN lasting=1 THEN spent END) AS spent_first,
      MIN(CASE WHEN lasting=1 THEN started_at END) AS first_at
    FROM (
      SELECT c.*,CASE WHEN c.succeeded=1 AND c.effect<>'none' AND c.blank=0
          AND c.path NOT LIKE '.tmp/%' AND c.path NOT LIKE 'tmp/%'
          AND (d.removed_at IS NULL OR d.removed_at<c.started_at) THEN 1 ELSE 0 END AS lasting
        FROM counted c LEFT JOIN removed d ON d.run_id=c.run_id AND d.path=c.path
       WHERE c.kind='tool'
    ) tools GROUP BY root_id,capability,activity,effect
  )`;

// Compaction and tools that call a model spend tokens outside the call ledger. Only the
// request trace names their run.
async function tracedRequests(engine: StorageEngine, actor: HostPrincipal) {
  if (!actor.ownerId)
    return `SELECT request_id,COALESCE(request_snapshot->'invocation'->>'runId',request_snapshot->>'runId') AS run_id FROM request_traces
       WHERE tenant_id=? AND user_id=? AND created_at>=?`;
  if ((await engine.describe('data_model_traces')).length)
    return `SELECT request_id,COALESCE(record->'requestSummary'->'invocation'->>'runId',record->'requestSummary'->>'runId') AS run_id FROM data_model_traces
       WHERE record->>'tenantId'=? AND record->>'userId'=? AND record->>'startedAt'>=?`;
}

const metered = (actor: HostPrincipal, traces: string | undefined) => `
  events AS MATERIALIZED (
    SELECT request_id,error_code,prompt_tokens,completion_tokens,cost_decimal,cost_micros,currency,
      CASE WHEN logical_id LIKE 'attempt:%:recovery:%'
        THEN SUBSTR(logical_id,1,LENGTH(RTRIM(logical_id,'0123456789'))-LENGTH(':recovery:'))
        ELSE logical_id END AS request,
      CASE WHEN implicit IS NULL AND explicit IS NULL THEN cached
        WHEN protocol LIKE 'anthropic.%' THEN COALESCE(implicit,0)+COALESCE(explicit,cached,0)
        ELSE COALESCE(implicit,cached,0)+COALESCE(explicit,0) END AS cached
    FROM (
      SELECT request_id,protocol,error_code,prompt_tokens,completion_tokens,
        CAST(cost_decimal AS TEXT) AS cost_decimal,CAST(cost_micros AS TEXT) AS cost_micros,currency,
        COALESCE(logical_request_id,request_id) AS logical_id,
        CAST(usage_detail->>'cacheReadTokens' AS BIGINT) AS cached,
        CAST(usage_detail->>'implicitCacheHitTokens' AS BIGINT) AS implicit,
        CAST(usage_detail->>'explicitCacheReadTokens' AS BIGINT) AS explicit
      FROM usage_events WHERE tenant_id=? AND subject_user_id=? AND created_at>=?
        AND ${actor.accountId ? 'account_id=?' : 'account_id IS NULL'}
    ) reported
  ), requests AS (
    SELECT request,COUNT(*) AS sent,
      SUM(CASE WHEN error_code='usage_unavailable' THEN 1 ELSE 0 END) AS missing,
      SUM(CASE WHEN error_code='usage_unavailable' THEN 0 ELSE prompt_tokens END) AS input,
      SUM(CASE WHEN error_code='usage_unavailable' THEN 0 ELSE completion_tokens END) AS output,
      SUM(CASE WHEN error_code='usage_unavailable' THEN 0 ELSE cached END) AS cached,
      SUM(CASE WHEN cached IS NULL AND prompt_tokens>0 AND COALESCE(error_code,'')<>'usage_unavailable'
        THEN 1 ELSE 0 END) AS cache_missing
    FROM events GROUP BY request
  ), ledger AS (
    SELECT root_id,'attempt:'||attempt_id AS request FROM calls WHERE kind='model'
  ), task_requests AS (
    SELECT root_id,request,0 AS extra FROM ledger
    ${
      traces
        ? `UNION SELECT f.root_id,e.request,1 FROM events e
      JOIN (${traces}) t ON t.request_id=e.request_id JOIN family f ON f.id=t.run_id
      LEFT JOIN ledger l ON l.root_id=f.root_id AND l.request=e.request WHERE l.request IS NULL`
        : ''
    }
  ), usage AS (
    SELECT t.root_id,SUM(t.extra) AS extra,
      SUM(CASE WHEN r.sent>1 THEN r.sent-1 ELSE 0 END) AS resends,
      SUM(CASE WHEN r.sent IS NULL THEN 1 ELSE r.missing END) AS unmetered,
      SUM(r.sent-r.missing) AS reported,SUM(r.input) AS input,SUM(r.output) AS output,
      SUM(r.cached) AS cached,SUM(r.cache_missing) AS cache_missing
    FROM task_requests t LEFT JOIN requests r ON r.request=t.request GROUP BY t.root_id
  )`;

const modelColumns = ['requests', 'assists', 'first_bytes', 'peak_bytes'];
const usageColumns = [
  'extra',
  'resends',
  'unmetered',
  'reported',
  'input',
  'output',
  'cached',
  'cache_missing'
];
const operationColumns = [
  'capability',
  'activity',
  'effect',
  'verified',
  'proven',
  'spent_last',
  'spent_first',
  'first_at'
];

/** Counts whole tasks inside the engine; unlike the call list, no call is left out. */
export async function readTaskEffort(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  runs: ReadonlyMap<string, MonitorRunRecord>,
  includeUsage: boolean,
  historyStart: ReadonlyMap<string, number>
) {
  if (!runs.size) return;
  const ids = [...runs.keys()];
  const scope = [
    ...ids.flatMap((id) => [id, String(historyStart.get(id)!)]),
    String(actor.tenantId),
    workspaceId,
    String(actor.userId)
  ];
  const params = [...scope];
  let usage = '';
  if (includeUsage) {
    const since = ids.map((id) => runs.get(id)!.createdAt).sort()[0]!;
    const reader = [String(actor.tenantId), String(actor.userId), since];
    const traces = await tracedRequests(engine, actor);
    usage = ',' + metered(actor, traces);
    params.push(...reader, ...(actor.accountId ? [actor.accountId] : []));
    if (traces) params.push(...reader);
  }
  const totals = includeUsage ? [...modelColumns, ...usageColumns] : modelColumns;
  const summaries = includeUsage
    ? `(SELECT root_id FROM models UNION SELECT root_id FROM usage) m
       LEFT JOIN models USING(root_id) LEFT JOIN usage USING(root_id)`
    : 'models m';
  const prices = includeUsage
    ? `
     UNION ALL
     SELECT t.root_id,${[...totals, ...operationColumns].map(() => 'NULL')},e.cost_decimal,e.cost_micros,e.currency,COUNT(*)
       FROM task_requests t JOIN events e ON t.request=e.request
      WHERE COALESCE(e.error_code,'')<>'usage_unavailable' AND e.currency IS NOT NULL
        AND (e.cost_decimal IS NOT NULL OR e.cost_micros IS NOT NULL)
      GROUP BY t.root_id,e.cost_decimal,e.cost_micros,e.currency`
    : '';
  const { rows } = await engine.query(
    `WITH RECURSIVE ${family(ids.length)},${calls}${usage}
     SELECT m.root_id,${totals},${operationColumns.map((name) => 'NULL AS ' + name)},
         CAST(NULL AS TEXT) AS cost_decimal,CAST(NULL AS TEXT) AS cost_micros,CAST(NULL AS TEXT) AS currency,CAST(NULL AS BIGINT) AS priced
       FROM ${summaries}
     UNION ALL
     SELECT root_id,${totals.map(() => 'NULL')},${operationColumns},NULL,NULL,NULL,NULL FROM operations${prices}`,
    params
  );
  const operations = new Map<string, Row[]>();
  const totalsByRoot = new Map<string, { priced: number; sums: Map<string, bigint> }>();
  for (const row of rows) {
    const id = String(row.root_id);
    if (row.priced != null) {
      const cost = monitorCost(row);
      if (!cost) continue;
      const total = totalsByRoot.get(id) ?? { priced: 0, sums: new Map<string, bigint>() };
      total.priced += Number(row.priced);
      total.sums.set(
        cost.currency,
        (total.sums.get(cost.currency) ?? 0n) +
          decimalToPicos(cost.costDecimal) * BigInt(String(row.priced))
      );
      totalsByRoot.set(id, total);
      continue;
    }
    if (row.capability == null) continue;
    operations.set(id, [...(operations.get(id) ?? []), row]);
  }
  const efforts = new Map<string, MonitorEffort>();
  for (const row of rows) {
    if (row.capability != null || row.priced != null) continue;
    const id = String(row.root_id);
    const run = runs.get(id)!;
    const requests = Number(row.requests);
    const total = totalsByRoot.get(id);
    const effort: MonitorEffort = {
      requests,
      assistRequests: Number(row.assists) + Number(row.extra ?? 0),
      ...taskUsage(row),
      ...(includeUsage
        ? {
            costs: [...(total?.sums ?? [])]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([currency, value]) => ({ currency, costDecimal: formatPicos(value) })),
            unpricedRequests: Number(row.reported ?? 0) - (total?.priced ?? 0)
          }
        : {}),
      toolBytes:
        row.first_bytes == null || row.peak_bytes == null
          ? null
          : { first: Number(row.first_bytes), peak: Number(row.peak_bytes) },
      ...taskResult(operations.get(id) ?? [], requests, run.status === 'succeeded'),
      confirmations: 0,
      answers: 0,
      followUps: 0,
      redone: false
    };
    efforts.set(id, effort);
    run.effort = effort;
  }
  if (efforts.size) await readInvolvement(engine, actor, ids, scope, efforts);
}

function taskUsage(row: Row) {
  const reported = Number(row.reported ?? 0) > 0;
  return {
    resends: row.resends == null ? null : Number(row.resends),
    unmetered: row.unmetered == null ? null : Number(row.unmetered),
    inputTokens: reported ? Number(row.input) : null,
    outputTokens: reported ? Number(row.output) : null,
    cachedTokens: reported && !Number(row.cache_missing) ? Number(row.cached) : null
  };
}

function taskResult(
  operations: Row[],
  requests: number,
  succeeded: boolean
): Pick<MonitorEffort, 'result' | 'requestsToResult' | 'verified' | 'closingRequests'> {
  let first: Row | undefined;
  let last: number | undefined;
  let proven = true;
  // Once a write is verified, reading again proves nothing more and counts as closing.
  const verified = operations.some((row) => Number(row.verified) === 1);
  const at = (row: Row) => Date.parse(String(row.first_at));
  for (const row of operations) {
    const capability = String(row.capability);
    const activity = row.activity == null ? undefined : String(row.activity);
    if (row.first_at != null && isMonitorResult(String(row.effect), activity, capability)) {
      if (Number(row.proven) !== 1) proven = false;
      if (
        !first ||
        (Number(row.spent_first) - Number(first.spent_first) || at(row) - at(first)) < 0
      )
        first = row;
    }
    if (activity !== 'ask' && isPlanWorkTool(capability) && !(verified && row.effect === 'none'))
      last = Math.max(last ?? 0, Number(row.spent_last));
  }
  if (first)
    return {
      result: { kind: 'change', name: String(first.capability) },
      requestsToResult: Number(first.spent_first),
      verified: proven,
      closingRequests: succeeded && last !== undefined ? requests - last : null
    };
  return {
    result: succeeded ? { kind: 'reply' } : null,
    requestsToResult: succeeded ? requests : null,
    verified: null,
    closingRequests: null
  };
}

async function readInvolvement(
  engine: StorageEngine,
  actor: HostPrincipal,
  ids: string[],
  scope: string[],
  efforts: ReadonlyMap<string, MonitorEffort>
) {
  // A policy, a peer grant and an expiry also settle an approval; their decider carries a prefix.
  const { rows } = await engine.query(
    `WITH RECURSIVE ${family(ids.length)}
     SELECT f.root_id,'confirmations' AS kind,COUNT(*) AS total FROM family f
       JOIN agent_run_tool_approvals a ON a.run_id=f.id
      WHERE a.status IN ('approved','rejected') AND a.decided_by NOT LIKE '%:%' GROUP BY f.root_id
     UNION ALL
     SELECT f.root_id,'answers',COUNT(*) FROM family f
       JOIN session_questions q ON q.asked_by_run=f.id AND q.session_id=f.session_id AND q.tenant_id=?
      WHERE q.status='answered' AND q.answered_by_type='human' GROUP BY f.root_id
     UNION ALL
     SELECT f.root_id,'followUps',COUNT(*) FROM family f
       JOIN session_inputs i ON i.adopted_by_run=f.id AND i.session_id=f.session_id AND i.tenant_id=?
      WHERE i.kind='steer' AND i.actor_type='human' GROUP BY f.root_id
     UNION ALL
     SELECT r.id,'redone',COUNT(*) FROM agent_runs r
       JOIN session_events e ON e.session_id=r.session_id AND e.type='session.conversation_restored'
      WHERE r.id IN (${marks(ids.length)}) AND COALESCE(r.answering_input_seq,r.source_input_seq)
        BETWEEN CAST(e.payload->'recovery'->'latest'->>'inputSeq' AS BIGINT)
          AND CAST(e.payload->'recovery'->'latest'->>'throughInputSeq' AS BIGINT) GROUP BY r.id`,
    [...scope, String(actor.tenantId), String(actor.tenantId), ...ids]
  );
  for (const row of rows) {
    const effort = efforts.get(String(row.root_id));
    if (!effort) continue;
    const kind = String(row.kind) as 'confirmations' | 'answers' | 'followUps' | 'redone';
    if (kind === 'redone') effort.redone = true;
    else effort[kind] = Number(row.total);
  }
}
