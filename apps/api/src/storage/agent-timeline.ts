import { createHash } from 'node:crypto';
import {
  runFailureCodeSchema,
  type MonitorPhase,
  type MonitorStep,
  type MonitorTimeline
} from '@keeco/contracts';
import {
  audienceOfRole,
  readSessionTaskEvents,
  visibleSessionTitle
} from '@keeco/plugins/sessions';
import { reportedCosts } from '@keeco/usage/money';
import { isMonitorRead, monitorRunMetrics } from '@keeco/monitor';
import type { EngineValue, StorageEngine } from '@keeco/storage';
import type { HostPrincipal } from '../host.js';
import {
  monitorCursor,
  parseMonitorCursor,
  readMonitorAgentProfiles,
  readMonitorRecords,
  validMonitorActor,
  visibleMonitorRuns
} from './agent-performance.js';
import { timelineRows } from './agent-timeline-query.js';
import { readMonitorModels } from './monitor-model.js';
import { monitorDecision } from './monitor-decisions.js';

type Row = Record<string, EngineValue>;
interface Options {
  runId: string;
  cursor?: string;
  limit: number;
  includeUsage: boolean;
}
const familyLimit = 512;
const hash = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const stepId = (row: Row) => hash(row.run_id, row.source, row.ref);
const count = (value: EngineValue | undefined) =>
  value != null && Number.isSafeInteger(Number(value)) && Number(value) >= 0
    ? Number(value)
    : undefined;

const phases = new Set<MonitorPhase>([
  'input',
  'admission',
  'queue',
  'planning',
  'routing',
  'context',
  'memory',
  'model',
  'tool',
  'approval',
  'question',
  'retry',
  'compaction',
  'child',
  'run',
  'output',
  'persist',
  'delivery',
  'browser',
  'session'
]);
const events = new Map<string, MonitorPhase>([
  ['run.created', 'admission'],
  ['run.started', 'run'],
  ['run.succeeded', 'run'],
  ['run.failed', 'run'],
  ['run.canceled', 'run'],
  ['run.cancel_requested', 'run'],
  ['run.refused', 'run'],
  ['run.rewound', 'run'],
  ['run.budget_extended', 'run'],
  ['run.approval_mode_changed', 'approval'],
  ['run.settled', 'persist'],
  ['call.approval_requested', 'approval'],
  ['call.approval_decided', 'approval'],
  ['call.re-dispatched', 'retry'],
  ['call.failed', 'run'],
  ['call.side-effect-unknown', 'run'],
  ['call.settled', 'run'],
  ['call.updated', 'session'],
  ['attempt.late_receipt_archived', 'persist'],
  ['attempt.receipt-archived', 'persist'],
  ['context.snapshot', 'context'],
  ['context.compaction', 'compaction'],
  ['context.compacted', 'compaction'],
  ['memory.used', 'memory'],
  ['model.routing.applied', 'routing'],
  ['plan.updated', 'planning'],
  ['graph.sealed', 'planning'],
  ['skill.applied', 'context'],
  ['plugin.applied', 'context'],
  ['knowledge.retrieved', 'context'],
  ['delegation.updated', 'child'],
  ['goal.updated', 'planning'],
  ['input.delivered', 'input'],
  ['input.queued', 'input'],
  ['input.rejected', 'input'],
  ['question.asked', 'question'],
  ['question.answered', 'question'],
  ['plugin.delivery', 'output'],
  ['application.delivery', 'output'],
  ['agent.message.committed', 'output'],
  ['agent.message.interrupted', 'output'],
  ['delivery.drafted', 'delivery'],
  ['delivery.approved', 'delivery'],
  ['delivery.receipt', 'delivery']
]);
const statuses = new Set([
  'accepted',
  'queued',
  'attached',
  'runtime_received',
  'applied',
  'processed',
  'rejected',
  'withdrawn',
  'blocked',
  'asked',
  'answered',
  'pending',
  'approved',
  'cancelled',
  'canceled',
  'canceling',
  'running',
  'failed',
  'succeeded',
  'intended',
  'dispatched',
  'unknown',
  'in-flight',
  'external-unknown',
  'refused',
  'superseded',
  'completed',
  'expired'
]);

// A plugin can put arbitrary text in an error code. Only known protocol codes are public.
const toolErrors = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'DISPATCH_REFUSED',
  'EXTERNAL_UNKNOWN',
  'INVALID_ARGS',
  'TOOL_APPROVAL_REJECTED',
  'APPLICATION_CALL_DECLARATION_REQUIRED',
  'invalid_tool_input',
  'native_tool_failed',
  'authentication_error',
  'invalid_request',
  'policy_denied',
  'rate_limited',
  'semantic_violation',
  'dlp_violation',
  'upstream_error',
  'unavailable',
  'cancelled',
  'deadline_exceeded',
  'queue_full'
]);

function safeName(value: EngineValue | undefined) {
  return typeof value === 'string' && /^[\w.-]{1,160}$/.test(value) ? value : undefined;
}

// A descendant cannot be reached through a parent the current principal can no longer inspect.
async function visibleFamily(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  runId: string
) {
  const rows = await visibleMonitorRuns(engine, actor, workspaceId, { runId, limit: familyLimit });
  const root = rows[0];
  if (!root || root.id !== runId || root.run_role === 'child') return null;
  const runs = new Map([[runId, root]]);
  const children = new Map<string, Row[]>();
  for (const row of rows.slice(1, familyLimit)) {
    const parent = String(row.parent_run_id);
    const group = children.get(parent) ?? [];
    group.push(row);
    children.set(parent, group);
  }
  for (const id of runs.keys()) {
    for (const row of children.get(id) ?? []) runs.set(String(row.id), row);
  }
  return { root, runs, partial: rows.length > familyLimit };
}

function describeStep(row: Row, run: Row, attempts: Map<string, string>): MonitorStep {
  const runId = String(row.run_id);
  const kind = String(row.kind);
  const step: MonitorStep = {
    id: stepId(row),
    runId,
    ...(run.run_role === 'child' ? { parentRunId: String(run.parent_run_id) } : {}),
    phase: 'run',
    startedAt: String(row.started_at)
  };
  if (row.ended_at != null)
    step.elapsedMs = Math.max(0, Date.parse(String(row.ended_at)) - Date.parse(step.startedAt));
  if (statuses.has(String(row.state))) step.status = String(row.state);
  if (row.failure_code) {
    const failure = runFailureCodeSchema.safeParse(row.failure_code);
    if (failure.success) step.errorCode = failure.data;
  }
  const callId = hash(runId, 'call', row.approval_call ?? row.ref);
  const decision = monitorDecision(row);
  if (decision) {
    step.phase = 'decision';
    step.decision = decision;
    step.status = decision.status;
    if (row.source === 'legacy' || row.source === 'decision') step.callId = callId;
    return step;
  }
  switch (row.source) {
    case 'run':
      step.phase = kind === 'child' ? 'child' : 'run';
      break;
    case 'queue':
      step.phase = 'queue';
      step.status = row.ended_at == null ? 'pending' : 'completed';
      break;
    case 'checkpoint':
      step.phase = 'persist';
      step.name = kind;
      step.recoveryPoint = String(row.ref);
      break;
    case 'event':
    case 'session':
      step.phase = events.get(kind) ?? (row.source === 'session' ? 'session' : 'run');
      if (events.has(kind)) step.name = kind;
      if (row.checkpoint_id) step.recoveryPoint = String(row.checkpoint_id);
      if (row.reply_call) step.callId = hash(runId, 'call', row.reply_call);
      if (kind === 'run.failed' || kind === 'call.failed') step.status = 'failed';
      if (kind === 'context.compaction') {
        if (['started', 'progress', 'finished'].includes(String(row.compact_phase)))
          step.name = 'context.compaction.' + String(row.compact_phase);
        if (['compacted', 'pruned', 'skipped', 'failed'].includes(String(row.compact_outcome)))
          step.status = String(row.compact_outcome);
        const input = count(row.source_bytes),
          output = count(row.result_bytes);
        if (input !== undefined) step.inputBytes = input;
        if (output !== undefined) step.outputBytes = output;
      }
      break;
    case 'input':
    case 'received':
    case 'processed':
      step.phase = 'input';
      step.name = 'input.' + String(row.source === 'input' ? 'accepted' : row.source);
      break;
    case 'approval': {
      step.phase = 'approval';
      step.callId = callId;
      const name = safeName(kind);
      if (name) step.name = name;
      break;
    }
    case 'question':
      step.phase = 'question';
      if (['none', 'dependencies', 'run'].includes(kind)) step.name = 'question.' + kind;
      break;
    case 'attempt':
      step.phase = Number(row.seq) > 1 ? 'retry' : 'run';
      step.callId = hash(runId, 'call', row.legacy_call);
      step.name = 'attempt.dispatched';
      if (kind === 'model') attempts.set(String(row.ref), runId);
      break;
    case 'legacy':
    case 'dispatch': {
      if (kind === 'settlement') {
        step.phase = 'persist';
        step.name = 'run.settled';
        break;
      }
      step.callId = callId;
      step.phase = kind === 'model' ? 'model' : 'tool';
      const refused = row.refused === 'true' || row.dispatch_state === 'refused';
      if (refused) step.status = 'refused';
      else if (row.dispatch_state === 'superseded') step.status = 'superseded';
      else if (row.phase === 'prepared') step.status = 'prepared';
      else if (row.is_error === 'true' && step.status === 'succeeded') step.status = 'failed';
      const dispatched =
        !refused && row.dispatch_state !== 'superseded' && row.phase !== 'prepared';
      if (kind === 'model') {
        step.name = run.model ? String(run.model) : 'model';
        if (dispatched && row.attempt_id) {
          attempts.set(String(row.attempt_id), runId);
          const tokens = count(row.tokens);
          if (tokens !== undefined) step.tokens = tokens;
        }
      } else {
        step.name = safeName(row.capability_id ?? row.capability) ?? 'tool';
        if (row.is_error === 'true' && toolErrors.has(String(row.tool_code)))
          step.errorCode = String(row.tool_code);
        if (dispatched && row.effect === 'none' && isMonitorRead(String(row.activity), step.name)) {
          step.read = true;
          step.repeatedRead = Number(row.occurrence) > 1;
        }
      }
      break;
    }
    case 'timing': {
      if (phases.has(kind as MonitorPhase)) step.phase = kind as MonitorPhase;
      const version = safeName(row.strategy_version);
      if (step.phase === 'context' && version) step.name = version;
      const elapsed = count(row.elapsed_ms);
      if (elapsed !== undefined) step.elapsedMs = elapsed;
      if (typeof row.error_code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(row.error_code)) {
        step.errorCode = row.error_code;
        if (step.phase !== 'retry') step.status = 'failed';
      }
      break;
    }
  }
  return step;
}

export async function readAgentTimeline(
  engine: StorageEngine,
  actor: HostPrincipal,
  workspaceId: string,
  options: Options
): Promise<MonitorTimeline | null> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200)
    throw new Error('invalid_monitor_window');
  if (!validMonitorActor(actor, workspaceId)) return null;
  const { runId, limit, includeUsage } = options;
  const cursor =
    options.cursor === undefined ? undefined : parseMonitorCursor(options.cursor, runId);
  const family = await visibleFamily(engine, actor, workspaceId, runId);
  if (!family) return null;
  const { runs, root } = family;
  const ids = [...runs.keys()];
  let rows = await timelineRows(engine, root, ids, options, cursor);
  if (cursor) {
    // The ordinal is a hint only: concurrent inserts at the same instant must not repeat a step.
    const index = rows.findIndex(
      (row) => row.cursor_at === cursor.at && stepId(row) === cursor.anchor
    );
    if (index < 0) throw new Error('invalid_monitor_cursor');
    if (index > 0 && rows.length === limit + 2)
      rows = await timelineRows(engine, root, ids, options, {
        at: cursor.at,
        position: cursor.position + index
      });
    else rows = rows.slice(index);
    if (!rows[0] || stepId(rows[0]) !== cursor.anchor) throw new Error('invalid_monitor_cursor');
    rows.shift();
  }
  const page = rows.slice(0, limit);
  const attempts = new Map<string, string>();
  const eventsBySeq = await readSessionTaskEvents(
    engine,
    { tenantId: actor.tenantId, workspaceId },
    String(root.session_id),
    page.flatMap((row) => (row.session_seq != null ? [Number(row.session_seq)] : [])),
    { audience: audienceOfRole(String(root.role)), historyFromInputSeq: Number(root.history_start) }
  );
  const visible = page.filter(
    (row) => row.source !== 'session' || eventsBySeq.has(Number(row.session_seq))
  );
  const childIds = new Set(visible.map((row) => String(row.run_id)));
  childIds.delete(runId);
  const childProfiles = await readMonitorAgentProfiles(
    engine,
    actor,
    [...childIds].map((id) => runs.get(id)!)
  );
  const steps = visible.map((row) => {
    const step = describeStep(row, runs.get(String(row.run_id))!, attempts);
    const agentProfile = childProfiles.get(step.runId);
    if (step.parentRunId && agentProfile) step.agentProfile = agentProfile;
    const record = row.session_seq == null ? undefined : eventsBySeq.get(Number(row.session_seq));
    if (record?.event) {
      step.event = record.event;
      if (record.reply !== undefined) step.reply = record.reply;
      if (record.evidence) step.evidence = record.evidence;
      if (row.source === 'session') {
        const { process } = record.event;
        if (!step.status && process.status !== 'unknown') step.status = process.status;
        if (process.kind === 'assistant') step.phase = 'output';
      }
    }
    return step;
  });
  if (attempts.size) {
    const requests = await readMonitorModels(engine, actor, {
      attemptRuns: attempts,
      includeUsage
    });
    visible.forEach((row, index) => {
      const id = row.source === 'attempt' ? row.ref : row.attempt_id;
      const matches =
        id && attempts.get(String(id)) === row.run_id ? requests.get(String(id)) : undefined;
      if (matches?.length) {
        const step = steps[index]!;
        step.requests = matches;
        const costs = reportedCosts(matches.flatMap((request) => request.costs ?? []));
        if (costs.length) step.costs = costs;
      }
    });
  }
  const record = cursor
    ? undefined
    : (await readMonitorRecords(engine, actor, workspaceId, [root], includeUsage)).runs.get(runId);
  const latest = await visibleFamily(engine, actor, workspaceId, runId);
  if (
    !latest ||
    latest.root.session_id !== root.session_id ||
    latest.root.role !== root.role ||
    latest.root.history_start !== root.history_start ||
    page.some((row) => {
      const id = String(row.run_id);
      return (
        !latest.runs.has(id) || latest.runs.get(id)!.parent_run_id !== runs.get(id)!.parent_run_id
      );
    })
  )
    return null;
  if (record)
    record.title = visibleSessionTitle(
      String(latest.root.title),
      latest.root.title_source,
      Number(latest.root.history_start)
    );
  const last = page.at(-1);
  return {
    runId,
    usageVisible: includeUsage,
    ...(record ? { run: monitorRunMetrics(record, Date.now(), reportedCosts) } : {}),
    sessionId: String(root.session_id),
    createdAt: String(root.created_at),
    steps,
    ...(last && rows.length > limit
      ? {
          nextCursor: monitorCursor(
            String(last.cursor_at),
            runId,
            Number(last.position_in_time),
            stepId(last)
          )
        }
      : {}),
    ...(family.partial ? { partial: true } : {})
  };
}
