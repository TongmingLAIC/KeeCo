import {
  compatibleTextSchema,
  localizedText,
  runStatusSchema,
  type MonitorAgentProfile
} from '@keeco/contracts';
import {
  isMonitorRead,
  type MonitorRunCall,
  type MonitorRunRecord,
  type MonitorRunSource
} from '@keeco/monitor';
import { audienceOfRole, readSessionTaskResults, visibleSessionTitle } from '@keeco/session';
import { ownsExecution, type EngineValue, type StorageEngine } from '@keeco/storage';
import type { HostPrincipal } from '../host.js';
import { monitorCost } from './monitor-model.js';
import { readDecisionCounts } from './monitor-decisions.js';
import { readTaskEffort } from './task-effort.js';

type Options = { limit: number; since: string; includeUsage: boolean; cursor?: string };
type Row = Record<string, EngineValue>;
const callLimit = 128;
const usageLimit = 8192;
const text = (value: EngineValue | undefined) => (value == null ? undefined : String(value));
const time = (value: EngineValue | undefined) => new Date(String(value)).toISOString();

export function monitorCursor(time: string, runId: string, position?: number, anchor?: string) {
  return Buffer.from(JSON.stringify([time, runId, position ?? null, anchor ?? null])).toString(
    'base64url'
  );
}

export function parseMonitorCursor(cursor: string, runId?: string) {
  if (/^[a-zA-Z0-9_-]{1,256}$/.test(cursor)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    } catch {
      throw new Error('invalid_monitor_cursor');
    }
    if (Array.isArray(parsed) && parsed.length === 4) {
      const [at, id, position, anchor] = parsed;
      if (
        typeof at === 'string' &&
        /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::\d{2})?)$/.test(
          at
        ) &&
        Number.isFinite(Date.parse(at)) &&
        new Date(at.slice(0, 10)).toISOString().slice(0, 10) === at.slice(0, 10) &&
        typeof id === 'string' &&
        /^[a-zA-Z0-9_-]{1,64}$/.test(id) &&
        (runId === undefined
          ? position === null && anchor === null
          : id === runId &&
            Number.isSafeInteger(position) &&
            position > 0 &&
            typeof anchor === 'string' &&
            /^[0-9a-f]{24}$/.test(anchor)) &&
        cursor === monitorCursor(at, id, position, anchor)
      )
        return { at, id, position: Number(position), anchor: String(anchor) };
    }
  }
  throw new Error('invalid_monitor_cursor');
}

export function validMonitorActor(actor: HostPrincipal, workspaceId: string) {
  return Boolean(
    actor.tenantId &&
    actor.userId &&
    workspaceId &&
    Boolean(actor.accountId) !== Boolean(actor.ownerId) &&
    (!actor.accountAuthentication || actor.accountAuthentication.accountId === actor.accountId)
  );
}

export async function visibleMonitorRuns(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  options: Options | { runId: string; limit: number }
): Promise<Row[]> {
  const timeline = 'runId' in options;
  const cursor =
    !timeline && options.cursor !== undefined ? parseMonitorCursor(options.cursor) : undefined;
  const scope = ownsExecution(engine, 'r.execution_scope');
  const directory = actor.accountId
    ? `JOIN identity_account_memberships a ON a.tenant_id=r.tenant_id AND a.user_id=m.principal_id
         AND a.account_id=? AND a.status='linked' AND a.linked_at<=r.created_at AND a.linked_at_epoch IS NOT NULL
       JOIN identity_accounts account ON account.id=a.account_id AND account.status='active'
       JOIN identity_users u ON u.tenant_id=a.tenant_id AND u.id=a.user_id AND u.status='active'
       JOIN identity_tenants t ON t.id=a.tenant_id AND t.status='active'`
    : '';
  const { rows } = await engine.query(
    `${
      timeline
        ? `WITH RECURSIVE family(id,session_id) AS (
        SELECT id,session_id FROM agent_runs WHERE id=? AND tenant_id=? AND workspace_id=?
          AND run_role IN ('root','continuation') AND principal_subject_kind='user' AND principal_subject_id=?
        UNION
        SELECT d.id,d.session_id FROM family f JOIN agent_runs d
          ON d.parent_run_id=f.id AND d.session_id=f.session_id AND d.run_role='child'
      )`
        : ''
    }
     SELECT r.id, r.session_id, r.status, r.created_at, r.updated_at, s.title, s.title_source,
            r.run_role, r.parent_run_id, r.execution_kind, r.sealed_strategy, m.role,
            CASE WHEN r.run_role<>'child' THEN (SELECT strategy_version FROM monitor_run_timings t
              WHERE t.run_id=r.id AND t.phase='context' AND t.strategy_version IS NOT NULL
              ORDER BY t.started_at,t.id LIMIT 1) END AS strategy_version,
            CAST(r.created_at AS TEXT) AS cursor_at,
            CASE WHEN m.history_grant THEN 0 ELSE COALESCE(m.history_from_input_seq,s.next_input_seq) END AS history_start,
            r.input->'principal'->'localOwnerAuthentication'->>'ownerId' AS owner_id,
            r.input->'principal'->'accountAuthentication'->>'accountId' AS account_id,
            r.input->'enterpriseMembership'->>'accountId' AS sealed_account,
            r.input->'enterpriseMembership'->>'linkedAt' AS sealed_link,
            ${actor.accountId ? 'a.linked_at_epoch' : 'NULL'} AS current_link,
            CASE WHEN CAST(r.binding->'agent' AS TEXT)='null'
                       AND r.binding->>'agentDebug' IS NULL AND r.binding->>'graph' IS NULL
                       AND COALESCE(r.sealed_strategy,'agent')='agent' THEN 1 END AS default_agent,
            r.binding->'agent'->>'agentId' AS agent_id,
            r.binding->'agent'->>'revisionId' AS agent_revision,
            r.binding->'agent'->>'revisionDigest' AS agent_digest,
            r.binding->'agentDebug'->>'agentId' AS debug_agent_id,
            r.binding->'agentDebug'->>'snapshotId' AS debug_snapshot,
            r.binding->'agentDebug'->>'behaviorDigest' AS debug_digest,
            r.binding->'model'->>'identifier' AS model,
            r.binding->'model'->>'upstreamModelId' AS upstream_model,
            r.binding->'model'->>'routeProtocol' AS route_protocol
       FROM agent_runs r
       ${timeline ? 'JOIN family f ON f.id=r.id AND f.session_id=r.session_id' : ''}
       JOIN sessions s ON s.id=r.session_id AND s.tenant_id=r.tenant_id AND s.workspace_id=r.workspace_id
       JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
         AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
       ${directory}
      WHERE r.tenant_id=? AND r.workspace_id=? AND ${scope.sql}
        AND r.principal_subject_kind='user' AND r.principal_subject_id=m.principal_id
        AND s.lifecycle<>'tombstoned'
        AND (m.history_grant OR COALESCE(m.history_from_input_seq,s.next_input_seq)<=r.source_input_seq)
        ${
          timeline
            ? "ORDER BY CASE WHEN r.run_role='child' THEN 1 ELSE 0 END,r.created_at,r.id"
            : `AND r.run_role IN ('root','continuation') AND r.created_at>=?
               ${cursor ? 'AND (r.created_at,r.id)<(?,?)' : ''}
             ORDER BY r.created_at DESC,r.id DESC`
        }
       LIMIT ?`,
    [
      ...(timeline ? [options.runId, actor.tenantId, workspaceId, actor.userId] : []),
      actor.userId,
      ...(actor.accountId ? [actor.accountId] : []),
      actor.tenantId,
      workspaceId,
      ...scope.params,
      ...(timeline ? [] : [options.since]),
      ...(cursor ? [cursor.at, cursor.id] : []),
      options.limit + 1
    ]
  );
  const visible = rows.filter((row) => {
    if (actor.ownerId)
      return row.owner_id === actor.ownerId && row.account_id == null && row.sealed_account == null;
    if (row.owner_id != null || (row.account_id != null && row.account_id !== actor.accountId))
      return false;
    return row.sealed_account != null
      ? row.sealed_account === actor.accountId &&
          row.sealed_link != null &&
          row.current_link === row.sealed_link
      : row.account_id === actor.accountId;
  });
  // Owner and membership seals are projected, never JSON filters. A stale seal at the
  // page boundary should not hide the next authorized run. Keep the fallback bounded.
  if (
    !timeline &&
    rows.length > options.limit &&
    visible.length <= options.limit &&
    options.limit <= 50
  )
    return visibleMonitorRuns(engine, actor, workspaceId, { ...options, limit: 200 });
  return visible.map(({ upstream_model, route_protocol, ...row }) => {
    const upstream = text(upstream_model)?.trim();
    if (!upstream) return row;
    // A connected device can seal only the enterprise resource ID instead of a model name.
    const opaque =
      route_protocol === 'keeco.device-model' &&
      text(row.model)?.endsWith('/' + encodeURIComponent(upstream));
    return { ...row, model: opaque ? '企业模型' : upstream };
  });
}

const agentName = compatibleTextSchema(200);

// Resolve only the public name pinned to each admitted run, including after rename or uninstall.
export async function readMonitorAgentProfiles(
  engine: StorageEngine,
  actor: HostPrincipal,
  headers: Row[]
) {
  const profiles = new Map<string, MonitorAgentProfile>();
  const pins: Record<'installed' | 'debug', string[][]> = { installed: [], debug: [] };
  for (const row of headers) {
    const runId = String(row.id);
    if (row.default_agent) {
      profiles.set(runId, { kind: 'default' });
      continue;
    }
    if (row.agent_id && row.debug_agent_id) continue;
    const debug = !!row.debug_agent_id;
    const agentId = text(debug ? row.debug_agent_id : row.agent_id);
    if (!agentId || !/^[\w-]{1,128}$/.test(agentId)) continue;
    const kind = debug ? 'debug' : 'installed';
    const revision = text(debug ? row.debug_snapshot : row.agent_revision);
    const digest = text(debug ? row.debug_digest : row.agent_digest);
    const profile: MonitorAgentProfile = { kind, agentId };
    profiles.set(runId, profile);
    if (!revision || !/^[\w-]{1,128}$/.test(revision)) continue;
    if (!debug) profile.revisionId = revision;
    if (digest) pins[kind].push([runId, agentId, revision, digest]);
  }
  for (const kind of ['installed', 'debug'] as const) {
    const batch = pins[kind];
    if (!batch.length) continue;
    const debug = kind === 'debug';
    const { rows } = await engine.query(
      `WITH pins(run_id,agent_id,revision_id,digest) AS (
         VALUES ${batch.map(() => '(CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT))').join(',')}
       )
       SELECT p.run_id,CAST(a.canonical_spec->'metadata'->'name' AS TEXT) AS name
       FROM pins p JOIN ${debug ? 'agent_authoring_snapshots' : 'agent_revisions'} a
         ON a.id=p.revision_id AND a.agent_id=p.agent_id AND a.tenant_id=?
         AND ${debug ? "a.behavior_digest=p.digest AND a.purpose='debug' AND a.created_by=?" : 'a.revision_digest=p.digest'}`,
      [...batch.flat(), actor.tenantId, ...(debug ? [actor.userId] : [])]
    );
    for (const row of rows) {
      const profile = profiles.get(String(row.run_id));
      const parsed = agentName.safeParse(JSON.parse(String(row.name)));
      const name = parsed.success && localizedText(parsed.data).trim();
      if (profile && profile.kind === kind && name) profile.name = name;
    }
  }
  return profiles;
}

export const taskCalls = `
  SELECT c.run_id,c.call_id,c.kind,c.intent_recorded_at,c.receipt_recorded_at,
         c.provider_or_tool,c.receipt_outcome,c.dispatch_state
    FROM agent_call_correlations c JOIN admitted r ON c.run_id=r.id`;

export const taskWaits = `
  SELECT r.id AS run_id,'queue' AS source,r.id AS ref,r.created_at AS started_at,
         MIN(e.occurred_at) AS ended_at,'queue' AS kind,NULL AS state,0 AS seq
    FROM admitted r LEFT JOIN agent_run_events e ON e.run_id=r.id AND e.type='run.started'
    GROUP BY r.id,r.created_at,r.status HAVING MIN(e.occurred_at) IS NOT NULL OR r.status='pending'
  UNION ALL
  SELECT a.run_id,'approval',a.call_id,a.requested_at,a.decided_at,a.tool_name,a.status,0
    FROM agent_run_tool_approvals a JOIN admitted r ON a.run_id=r.id
  UNION ALL
  SELECT r.id,'question',q.question_id,q.created_at,q.answered_at,q.blocking,q.status,0
    FROM admitted r JOIN session_questions q ON q.session_id=r.session_id AND q.tenant_id=r.tenant_id
      AND q.asked_by_run=r.id AND (q.source_input_seq>=r.history_start OR r.history_start=0)`;

async function readWaits(
  engine: StorageEngine,
  headers: Row[],
  runs: Map<string, MonitorRunRecord>
) {
  const { rows } = await engine.query(
    `WITH scope(id,history_start) AS (
       VALUES ${headers.map(() => '(CAST(? AS TEXT),CAST(? AS BIGINT))').join(',')}
     ), admitted AS (
       SELECT r.id,r.created_at,r.status,r.session_id,r.tenant_id,s.history_start
         FROM agent_runs r JOIN scope s ON s.id=r.id
     ), waits AS (${taskWaits}), ordered AS (
       SELECT run_id,started_at,ended_at,
              ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY started_at,source,ref) AS ordinal
         FROM waits WHERE ended_at>started_at AND (source<>'question' OR kind='run')
     )
     SELECT * FROM ordered WHERE ordinal<=?`,
    [...headers.flatMap((r) => [String(r.id), Number(r.history_start)]), callLimit + 1]
  );
  for (const row of rows) {
    const run = runs.get(String(row.run_id))!;
    if (Number(row.ordinal) > callLimit) run.partial = true;
    else (run.waits ??= []).push({ startedAt: time(row.started_at), endedAt: time(row.ended_at) });
  }
}

export const monitorCallMetadata = (includeUsage: boolean) => `
       CASE WHEN c.kind='model' THEN c.attempt_id END AS attempt_id,
       CASE WHEN c.kind='model' THEN c.intent->'entry'->>'phase' END AS phase,
       ${includeUsage ? "CASE WHEN c.kind='model' THEN c.receipt->'usage'->>'totalTokens' END AS tokens," : ''}
       CASE WHEN c.kind='tool' THEN COALESCE(c.pin_capability,c.provider_or_tool) END AS capability,
       CASE WHEN c.kind='tool' THEN c.intent->>'activity' END AS activity,
       CASE WHEN c.kind='tool' THEN c.intent->>'sideEffect' END AS effect,
       CASE WHEN c.kind='tool' THEN CAST(c.intent->'notDispatched' AS TEXT) END AS refused,
       CASE WHEN c.kind='tool' THEN CAST(c.receipt->'result'->'isError' AS TEXT) END AS is_error`;

// Only the rank leaves the engine. Non-dispatched and unidentifiable calls cannot establish a duplicate.
export const monitorReadKey = `c.pin_capability,
         CASE WHEN c.kind='tool' THEN c.intent->'executionPin'->>'operation' END,
         CASE WHEN c.kind='tool' THEN c.intent->>'schemaDigest' END,
         CASE WHEN c.kind='tool' AND c.intent->>'sideEffect'='none'
                   AND c.dispatch_state NOT IN ('refused','superseded')
                   AND COALESCE(CAST(c.intent->'notDispatched' AS TEXT),'false')<>'true' THEN
           CASE WHEN c.pin_capability IS NULL OR c.intent->>'arguments' IS NULL THEN c.call_id
                ELSE CAST(c.intent->'arguments' AS TEXT) END
         ELSE c.call_id END`;

async function readCalls(engine: StorageEngine, ids: string[], includeUsage: boolean) {
  // Keep payloads inside the engine. Equal argument documents get the same rank within a run.
  const { rows } = await engine.query(
    `WITH admitted AS (SELECT id FROM agent_runs WHERE id IN (${ids.map(() => '?').join(',')})),
     task_calls AS (${taskCalls}), ordered AS (
       SELECT run_id, call_id,
         ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY intent_recorded_at,call_id) AS ordinal
       FROM task_calls
       WHERE kind IN ('model','tool') AND dispatch_state NOT IN ('refused','superseded')
         AND provider_or_tool<>'bridge-settlement'
     )
     SELECT c.run_id,o.ordinal,c.kind,c.intent_recorded_at,c.receipt_recorded_at,c.receipt_outcome,
       ${monitorCallMetadata(includeUsage)},
       DENSE_RANK() OVER (PARTITION BY c.run_id ORDER BY ${monitorReadKey}) AS argument_group
     FROM ordered o JOIN agent_call_correlations c ON c.run_id=o.run_id AND c.call_id=o.call_id
     WHERE o.ordinal<=? ORDER BY c.run_id,o.ordinal`,
    [...ids, callLimit + 1]
  );
  return rows;
}

async function applyUsage(
  engine: StorageEngine,
  actor: HostPrincipal,
  attempts: Map<string, { run: MonitorRunRecord; call: MonitorRunCall }>
) {
  if (!attempts.size) return;
  const selected = [...attempts.values()];
  const since = selected.reduce(
    (start, { run }) => (run.createdAt < start ? run.createdAt : start),
    selected[0]!.run.createdAt
  );
  const runIds = [...new Set(selected.map(({ run }) => run.runId))];
  const { rows } = await engine.query(
    `WITH requests AS (
       SELECT 'attempt:'||attempt_id AS request FROM agent_call_correlations
        WHERE run_id IN (${runIds.map(() => '?').join(',')}) AND kind='model'
     ), events AS (
       SELECT id,COALESCE(logical_request_id,request_id) AS logical_id,total_tokens,error_code,created_at,
              cost_decimal,CAST(cost_micros AS TEXT) AS cost_micros,currency
         FROM usage_events
        WHERE tenant_id=? AND subject_user_id=? AND created_at>=?
          ${actor.accountId ? 'AND account_id=?' : 'AND account_id IS NULL'}
     )
     SELECT logical_id,total_tokens,error_code,created_at,cost_decimal,cost_micros,currency FROM events
      WHERE CASE WHEN logical_id LIKE 'attempt:%:recovery:%'
                 THEN SUBSTR(logical_id,1,LENGTH(RTRIM(logical_id,'0123456789'))-LENGTH(':recovery:'))
                 ELSE logical_id END IN (SELECT request FROM requests)
      ORDER BY created_at DESC,id DESC LIMIT ?`,
    [
      ...runIds,
      actor.tenantId,
      actor.userId,
      since,
      ...(actor.accountId ? [actor.accountId] : []),
      usageLimit + 1
    ]
  );
  const metered = new Map<string, Row[]>();
  for (const row of rows.slice(0, usageLimit)) {
    const id = /^attempt:([^:]+)(?::recovery:[1-9][0-9]*)?$/.exec(String(row.logical_id))?.[1];
    if (!id || !attempts.has(id)) continue;
    const group = metered.get(id) ?? [];
    group.push(row);
    metered.set(id, group);
  }
  for (const [id, { run, call }] of attempts) {
    if (rows.length > usageLimit && call.startedAt <= String(rows[usageLimit]!.created_at)) {
      run.partial = true;
      continue;
    }
    const group = metered.get(id);
    if (!group) continue;
    if (
      call.tokens === undefined &&
      group.every(
        (row) =>
          row.error_code !== 'usage_unavailable' &&
          row.total_tokens != null &&
          Number.isSafeInteger(Number(row.total_tokens)) &&
          Number(row.total_tokens) >= 0
      )
    )
      call.tokens = group.reduce((sum, row) => sum + Number(row.total_tokens), 0);
    for (const row of group) {
      if (row.error_code === 'usage_unavailable') continue;
      const cost = monitorCost(row);
      if (cost) (run.costs ??= []).push(cost);
    }
  }
}

export async function readAgentPerformance(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  options: Options
): Promise<MonitorRunSource> {
  if (
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 50 ||
    !Number.isFinite(Date.parse(options.since))
  )
    throw new Error('invalid_monitor_window');
  if (!validMonitorActor(actor, workspaceId))
    return { runs: [], truncated: false, usageVisible: false };
  const headers = await visibleMonitorRuns(engine, actor, workspaceId, options);
  const usageVisible = options.includeUsage;
  if (!headers.length) return { runs: [], truncated: false, usageVisible };
  const { runs, admitted } = await readMonitorRecords(
    engine,
    actor,
    workspaceId,
    headers.slice(0, options.limit),
    usageVisible
  );
  // Session access and title visibility may have changed while the receipts were read.
  const current = await visibleMonitorRuns(engine, actor, workspaceId, options);
  const page = current.filter((row) => {
    const initial = admitted.get(String(row.id));
    return (
      initial &&
      initial.sessionId === row.session_id &&
      initial.access.audience === audienceOfRole(String(row.role)) &&
      initial.access.historyFromInputSeq === Number(row.history_start)
    );
  });
  const last = page.at(-1);
  const truncated = current.length > options.limit;
  return {
    usageVisible,
    runs: page.map((row) => {
      const run = runs.get(String(row.id))!;
      run.title = visibleSessionTitle(
        String(row.title),
        row.title_source,
        Number(row.history_start)
      );
      return run;
    }),
    truncated,
    ...(truncated && last
      ? { nextCursor: monitorCursor(String(last.cursor_at), String(last.id)) }
      : {})
  };
}

// Callers must recheck the admitted runs and history grants after reading their receipts.
export async function readMonitorRecords(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  headers: Row[],
  includeUsage: boolean
) {
  const runs = new Map<string, MonitorRunRecord>();
  const profiles = await readMonitorAgentProfiles(engine, actor, headers);
  for (const row of headers) {
    const runId = String(row.id);
    const agentProfile = profiles.get(runId);
    const kind = row.execution_kind == null ? 'legacy' : String(row.execution_kind);
    const strategy =
      row.sealed_strategy === 'agent' || row.sealed_strategy === 'graph'
        ? `${kind}/${row.sealed_strategy}`
        : kind;
    const version = text(row.strategy_version);
    runs.set(runId, {
      runId,
      sessionId: String(row.session_id),
      title: visibleSessionTitle(String(row.title), row.title_source, Number(row.history_start)),
      status: runStatusSchema.parse(row.status),
      createdAt: time(row.created_at),
      updatedAt: time(row.updated_at),
      ...(agentProfile ? { agentProfile } : {}),
      ...(row.model ? { model: String(row.model) } : {}),
      ...(kind === 'harness' || kind === 'legacy' ? { strategy } : {}),
      ...(version && /^[\w.-]{1,96}$/.test(version) ? { version } : {}),
      calls: []
    });
  }
  const attempts = new Map<string, { run: MonitorRunRecord; call: MonitorRunCall }>();
  const seen = new Set<string>();
  for (const row of await readCalls(engine, [...runs.keys()], includeUsage)) {
    const run = runs.get(String(row.run_id))!;
    if (Number(row.ordinal) > callLimit) {
      run.partial = true;
      continue;
    }
    if (row.refused === 'true' || row.phase === 'prepared') continue;
    const model = row.kind === 'model';
    const call: MonitorRunCall = {
      kind: model ? 'model' : 'tool',
      name: model ? (run.model ?? 'model') : String(row.capability),
      startedAt: time(row.intent_recorded_at),
      endedAt: row.receipt_recorded_at == null ? null : time(row.receipt_recorded_at),
      outcome: row.is_error === 'true' ? 'failed' : (text(row.receipt_outcome) ?? null)
    };
    if (model && includeUsage) {
      if (row.tokens != null && Number.isSafeInteger(Number(row.tokens)) && Number(row.tokens) >= 0)
        call.tokens = Number(row.tokens);
      attempts.set(String(row.attempt_id), { run, call });
    } else if (!model && row.effect === 'none' && isMonitorRead(text(row.activity), call.name)) {
      const key = JSON.stringify([run.runId, call.name, row.argument_group]);
      call.read = true;
      call.repeatedRead = seen.has(key);
      seen.add(key);
    }
    run.calls.push(call);
  }
  if (includeUsage) await applyUsage(engine, actor, attempts);
  await readWaits(engine, headers, runs);
  await readDecisionCounts(engine, headers, runs, callLimit);
  await readTaskEffort(
    engine,
    actor,
    workspaceId,
    runs,
    includeUsage,
    new Map(headers.map((row) => [String(row.id), Number(row.history_start)]))
  );
  const admitted = new Map(
    headers.map((row) => [
      String(row.id),
      {
        sessionId: String(row.session_id),
        access: {
          audience: audienceOfRole(String(row.role)),
          historyFromInputSeq: Number(row.history_start)
        }
      }
    ])
  );
  const results = await readSessionTaskResults(
    engine,
    { tenantId: actor.tenantId, workspaceId },
    admitted
  );
  for (const [id, result] of results) runs.get(id)!.result = result;
  return { runs, admitted };
}
