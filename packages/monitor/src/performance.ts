import type {
  MonitorCost,
  MonitorDiagnostic,
  MonitorEffort,
  RunStatus,
  MonitorPerformance,
  MonitorRunMetrics,
  SessionConversationEvent
} from '@keeco/contracts';

export interface MonitorRunCall {
  kind: 'model' | 'tool';
  name: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  tokens?: number;
  read?: boolean;
  repeatedRead?: boolean;
}

export interface MonitorRunRecord {
  decisions?: MonitorRunMetrics['decisions'];
  runId: string;
  sessionId: string;
  result?: SessionConversationEvent;
  title: string;
  agentProfile?: MonitorRunMetrics['agentProfile'];
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  model?: string;
  strategy?: string;
  version?: string;
  calls: MonitorRunCall[];
  waits?: { startedAt: string; endedAt: string }[];
  costs?: MonitorCost[];
  partial?: boolean;
  effort?: MonitorEffort;
}

export interface MonitorRunSource {
  usageVisible?: boolean;
  runs: MonitorRunRecord[];
  truncated: boolean;
  nextCursor?: string;
}

const readActivities = new Set([
  'search',
  'resourceRead',
  'fileFind',
  'fileRead',
  'webRead',
  'knowledge',
  'memoryRead',
  'skillRead'
]);
const readCapabilities = new Set([
  'session.current',
  'session.search',
  'session.read',
  'session.messages.read',
  'session.status',
  'project.search',
  'project.read',
  'project.materials.list',
  'project.sessions.search',
  'organization.people.search',
  'organization.teams.search',
  'todos.read',
  'notifications.read'
]);

/** Metrics classification only. The caller first verifies the admitted read-only intent. */
export function isMonitorRead(activity: string | undefined, capability?: string): boolean {
  return readActivities.has(activity ?? '') || readCapabilities.has(capability ?? '');
}

const preparations = new Set(['knowledge.brief', 'office.create', 'office.open']);
const coordination = /^(?:agent|browser|catalog|intent|memory|session|shell|skill|tools)\./;

/**
 * Metrics classification only: whether a completed call left something the user asked for.
 * A command and an undeclared plugin tool may only have read, so neither counts.
 */
export function isMonitorResult(
  effect: string,
  activity: string | undefined,
  capability: string
): boolean {
  if (effect !== 'idempotent' && effect !== 'external-unknown') return false;
  if (activity === 'fileWrite' || activity === 'generate') return true;
  if (capability.startsWith('plugin.')) return effect === 'idempotent';
  return activity !== 'command' && !preparations.has(capability) && !coordination.test(capability);
}

export function summarizeMeasurements(
  rows: readonly Record<string, number | null | undefined>[],
  { totals = false } = {}
) {
  const summary: Record<
    string,
    { n: number; total?: number; mean: number; p50: number; p95: number; max: number }
  > = {};
  for (const key of new Set(rows.flatMap((row) => Object.keys(row)))) {
    const values = rows
      .map((row) => row[key])
      .filter((value): value is number => Number.isFinite(value))
      .sort((a, b) => a - b);
    const n = values.length;
    if (!n) continue;
    const total = values.reduce((a, b) => a + b, 0);
    summary[key] = {
      n,
      ...(totals ? { total } : {}),
      mean: totals ? Math.round((100 * total) / n) / 100 : Math.round(total / n),
      p50: values[Math.ceil(0.5 * n) - 1]!,
      p95: values[Math.ceil(0.95 * n) - 1]!,
      max: values[n - 1]!
    };
  }
  return summary;
}

/** Merge overlapping requests. Model and tool time may still overlap each other. */
export function monitorWallTime(
  intervals: readonly { startedAt: number; endedAt: number }[]
): number {
  let total = 0;
  let end = -Infinity;
  for (const call of [...intervals].sort((a, b) => a.startedAt - b.startedAt)) {
    total += Math.max(0, call.endedAt - Math.max(end, call.startedAt));
    end = Math.max(end, call.endedAt);
  }
  return Math.round(total);
}

export interface MonitorPerformanceRequest {
  days: 1 | 7 | 30;
  cursor?: string;
  read(scope: { since: string; limit: number; cursor?: string }): Promise<MonitorRunSource>;
  sumCosts(rows: readonly MonitorCost[]): MonitorCost[];
}

const completed = (status: RunStatus) =>
  status === 'succeeded' || status === 'failed' || status === 'canceled';

export function monitorRunMetrics(
  run: MonitorRunRecord,
  now: number,
  sumCosts: MonitorPerformanceRequest['sumCosts']
): MonitorRunMetrics {
  const start = Date.parse(run.createdAt);
  const ended = completed(run.status);
  const end = ended ? Date.parse(run.updatedAt) : now;
  const models = [],
    tools = [];
  const segments: NonNullable<MonitorRunMetrics['segments']> = [];
  function measure(
    phase: 'model' | 'tool' | 'wait',
    { startedAt, endedAt }: { startedAt: string; endedAt: string | null }
  ) {
    const from = Math.max(start, Date.parse(startedAt));
    const to = endedAt ? Math.min(end, Date.parse(endedAt)) : ended ? from : end;
    if (to > from) segments.push({ phase, startMs: from - start, elapsedMs: to - from });
    return { startedAt: from, endedAt: to };
  }
  for (const wait of run.waits ?? []) measure('wait', wait);
  const byTool = new Map<
    string,
    { intervals: { startedAt: number; endedAt: number }[]; failed: number; repeatedReads: number }
  >();
  let tokens: number | null = run.partial ? null : 0;
  let firstReadMs: number | null = null;
  let streak = 0,
    longestStreak = 0,
    failedModels = 0;
  let readCalls = 0,
    repeatedReads = 0,
    failedTools = 0;
  for (const call of run.calls) {
    const interval = measure(call.kind, call);
    if (call.kind === 'model') {
      models.push(interval);
      if (call.outcome === 'failed' || call.outcome === 'external-unknown') failedModels++;
      tokens = tokens !== null && call.tokens !== undefined ? tokens + call.tokens : null;
    } else {
      tools.push(interval);
      const name = /^[\w.-]{1,160}$/.test(call.name) ? call.name : 'other';
      const group = byTool.get(name) ?? { intervals: [], failed: 0, repeatedReads: 0 };
      group.intervals.push(interval);
      byTool.set(name, group);
      const failed = call.outcome === 'failed' || call.outcome === 'external-unknown';
      streak = failed || call.repeatedRead ? streak + 1 : 0;
      longestStreak = Math.max(longestStreak, streak);
      if (failed) {
        group.failed++;
        failedTools++;
      }
      if (call.read) {
        readCalls++;
        if (call.repeatedRead) {
          group.repeatedReads++;
          repeatedReads++;
        }
        if (call.endedAt && call.outcome === 'succeeded') {
          const time = Math.max(0, interval.endedAt - start);
          firstReadMs = firstReadMs === null ? time : Math.min(firstReadMs, time);
        }
      }
    }
  }
  const elapsedMs = Math.max(0, end - start);
  const toolWallMs = monitorWallTime(tools);
  const parallelMs =
    tools.reduce((sum, t) => sum + Math.max(0, t.endedAt - t.startedAt), 0) - toolWallMs;
  const otherMs = Math.max(0, elapsedMs - monitorWallTime([...models, ...tools]));
  const diagnostics: MonitorDiagnostic[] = [];
  if (repeatedReads) diagnostics.push({ code: 'repeat', value: repeatedReads });
  if (failedTools) diagnostics.push({ code: 'failures', value: failedTools });
  if (failedModels) diagnostics.push({ code: 'model-failures', value: failedModels });
  if (longestStreak >= 3) diagnostics.push({ code: 'no-progress', value: longestStreak });
  if (parallelMs) diagnostics.push({ code: 'parallel', value: parallelMs });
  if (!run.partial && firstReadMs !== null && firstReadMs >= 30_000)
    diagnostics.push({ code: 'slow-read', value: firstReadMs });
  if (!run.partial && otherMs >= 30_000) diagnostics.push({ code: 'long-wait', value: otherMs });
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    ...(run.decisions?.length ? { decisions: run.decisions } : {}),
    ...(run.result ? { result: run.result } : {}),
    ...(run.effort ? { effort: run.effort } : {}),
    title: run.title,
    ...(run.agentProfile ? { agentProfile: run.agentProfile } : {}),
    ...(run.model ? { model: run.model } : {}),
    ...(run.strategy ? { strategy: run.strategy } : {}),
    ...(run.version ? { version: run.version } : {}),
    diagnostics,
    segments: segments.sort((a, b) => a.startMs - b.startMs),
    parallelMs,
    ...(!run.partial ? { otherMs } : {}),
    status: run.status,
    createdAt: run.createdAt,
    elapsedMs,
    modelCalls: models.length,
    toolCalls: tools.length,
    modelWallMs: monitorWallTime(models),
    toolWallMs,
    tools: [...byTool]
      .map(([name, { intervals, failed, repeatedReads }]) => ({
        name,
        calls: intervals.length,
        failed,
        repeatedReads,
        wallMs: monitorWallTime(intervals)
      }))
      .sort((a, b) => b.wallMs - a.wallMs),
    firstReadMs: run.partial ? null : firstReadMs,
    readCalls,
    repeatedReads,
    failedTools,
    tokens: models.length ? tokens : null,
    costs: sumCosts(run.costs ?? []),
    partial: run.partial === true
  };
}

/** Per-request view over the authorized ledger. No account data enters the diagnostic event ring. */
export async function readMonitorPerformance(
  request: MonitorPerformanceRequest
): Promise<MonitorPerformance> {
  const limit = 50;
  const since = new Date(Date.now() - request.days * 86_400_000).toISOString();
  const source = await request.read({
    since,
    limit,
    ...(request.cursor ? { cursor: request.cursor } : {})
  });
  const now = Date.now();
  const runs = source.runs
    .slice(0, limit)
    .map((run) => monitorRunMetrics(run, now, request.sumCosts));
  const settled = runs.filter((row) => completed(row.status));
  const distribution = summarizeMeasurements(
    settled.map(({ elapsedMs }) => ({ elapsedMs }))
  ).elapsedMs;
  const counts = summarizeMeasurements(
    runs.map(({ modelCalls, toolCalls, failedTools, readCalls, repeatedReads, tokens }) => ({
      modelCalls,
      toolCalls,
      failedTools,
      readCalls,
      repeatedReads,
      tokens
    })),
    { totals: true }
  );
  return {
    since,
    ...(source.usageVisible !== undefined ? { usageVisible: source.usageVisible } : {}),
    generatedAt: new Date(now).toISOString(),
    limit,
    truncated: source.truncated || source.runs.length > limit,
    ...(source.nextCursor ? { nextCursor: source.nextCursor } : {}),
    runs,
    summary: {
      completed: settled.length,
      succeeded: settled.filter((row) => row.status === 'succeeded').length,
      running: runs.length - settled.length,
      p50Ms: distribution?.p50 ?? null,
      p95Ms: distribution?.p95 ?? null,
      modelCalls: counts.modelCalls?.total ?? 0,
      toolCalls: counts.toolCalls?.total ?? 0,
      failedTools: counts.failedTools?.total ?? 0,
      readCalls: counts.readCalls?.total ?? 0,
      repeatedReads: counts.repeatedReads?.total ?? 0,
      tokens:
        counts.tokens?.n === runs.filter((run) => run.modelCalls > 0).length
          ? (counts.tokens?.total ?? null)
          : null,
      costs: request.sumCosts(runs.flatMap((row) => row.costs)),
      partial: runs.some((run) => run.partial)
    }
  };
}
