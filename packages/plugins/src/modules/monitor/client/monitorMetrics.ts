import type { MonitorPerformance, MonitorRunMetrics } from '@keeco/contracts';
import { reportedCosts } from '@keeco/usage/money';
import { formatDateTime } from '@keeco/shared/dateTime';
import { agentKey, finished } from './monitorFormat';

function distribution(durations: number[]) {
  durations.sort((a, b) => a - b);
  return {
    p50Ms: durations[Math.ceil(durations.length * 0.5) - 1] ?? null,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null
  };
}

export function recordedTokens(runs: MonitorRunMetrics[]) {
  const recorded = runs.filter((row) => row.tokens != null);
  return {
    count: recorded.length,
    total: recorded.length ? recorded.reduce((sum, row) => sum + row.tokens!, 0) : null
  };
}

function usage(runs: MonitorRunMetrics[]) {
  const models = runs.filter((row) => row.modelCalls);
  return {
    tokens:
      models.length && models.every((row) => row.tokens !== null)
        ? models.reduce((n, row) => n + row.tokens!, 0)
        : null,
    costs: reportedCosts(runs.flatMap((row) => row.costs))
  };
}

function withoutUsage({ effort: source, ...run }: MonitorRunMetrics): MonitorRunMetrics {
  const effort = source ? { ...source } : undefined;
  if (effort) {
    delete effort.costs;
    delete effort.unpricedRequests;
  }
  return {
    ...run,
    tokens: null,
    costs: [],
    ...(effort && {
      effort: {
        ...effort,
        resends: null,
        unmetered: null,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null
      }
    })
  };
}

export function combineReports(
  pages?: MonitorPerformance[],
  agent?: string | null
): MonitorPerformance | undefined {
  const first = pages?.[0];
  if (!first || !pages) return;
  const restricted = pages.some((page) => page.usageVisible === false);
  if (!restricted && pages.length === 1 && !agent) return first;
  const seen = new Set<string>();
  const runs = pages
    .flatMap((page) => page.runs)
    .filter(({ runId, agentProfile }) => {
      if (agent && agentKey(agentProfile) !== agent) return false;
      if (seen.has(runId)) return false;
      seen.add(runId);
      return true;
    })
    .map((run) => (restricted ? withoutUsage(run) : run));
  const completed = runs.filter((row) => finished(row.status));
  const sum = (key: 'modelCalls' | 'toolCalls' | 'failedTools' | 'readCalls' | 'repeatedReads') =>
    runs.reduce((n, row) => n + row[key], 0);
  return {
    ...first,
    ...(restricted ? { usageVisible: false } : {}),
    truncated: pages.at(-1)!.truncated,
    nextCursor: pages.at(-1)!.nextCursor,
    runs,
    summary: {
      completed: completed.length,
      succeeded: completed.filter((row) => row.status === 'succeeded').length,
      running: runs.length - completed.length,
      ...distribution(completed.map((row) => row.elapsedMs)),
      modelCalls: sum('modelCalls'),
      toolCalls: sum('toolCalls'),
      failedTools: sum('failedTools'),
      readCalls: sum('readCalls'),
      repeatedReads: sum('repeatedReads'),
      partial: runs.some((row) => row.partial),
      ...usage(runs)
    }
  };
}

export type Dimension = 'period' | 'agent' | 'model' | 'tool' | 'strategy' | 'version' | 'result';

/** A capability always has a dot, so neither fixed key can collide with one. */
export function resultKey({ effort }: MonitorRunMetrics) {
  if (!effort) return;
  const { result } = effort;
  return !result ? 'none' : result.kind === 'reply' ? 'reply' : result.name;
}

function effortSummary(runs: MonitorRunMetrics[]) {
  const median = (key: 'requestsToResult' | 'closingRequests') =>
    distribution(runs.flatMap(({ effort }) => effort?.[key] ?? [])).p50Ms;
  const changed = runs.filter((run) => run.status === 'succeeded' && run.effort?.verified != null);
  return {
    toResult: median('requestsToResult'),
    closing: median('closingRequests'),
    changed: changed.length,
    verified: changed.filter((run) => run.effort!.verified).length
  };
}

const timeKey = (date: string, hourly: boolean) =>
  formatDateTime(date).slice(0, hourly ? 13 : 10) + (hourly ? ':00' : '');

export function compareRuns(runs: MonitorRunMetrics[], dimension: Dimension, hourly: boolean) {
  const groups = new Map<
    string | undefined,
    {
      runs: MonitorRunMetrics[];
      durations: number[];
      succeeded: number;
      failed: number;
      toolCalls: number;
      toolFailures: number;
      partial: boolean;
    }
  >();
  for (const run of runs) {
    const add = (label: string | undefined, elapsed: number, calls: number, failures: number) => {
      const group = groups.get(label) ?? {
        runs: [] as MonitorRunMetrics[],
        durations: [] as number[],
        succeeded: 0,
        failed: 0,
        toolCalls: 0,
        toolFailures: 0,
        partial: false
      };
      group.runs.push(run);
      if (finished(run.status)) {
        group.durations.push(elapsed);
        if (run.status === 'succeeded') group.succeeded++;
        if (run.status === 'failed') group.failed++;
      }
      group.toolCalls += calls;
      group.toolFailures += failures;
      group.partial ||= run.partial;
      groups.set(label, group);
    };
    if (dimension === 'tool') {
      for (const tool of run.tools) add(tool.name, tool.wallMs, tool.calls, tool.failed);
    } else {
      const key =
        dimension === 'period'
          ? timeKey(run.createdAt, hourly)
          : dimension === 'agent'
            ? agentKey(run.agentProfile)
            : dimension === 'result'
              ? resultKey(run)
              : run[dimension];
      add(key, run.elapsedMs, run.toolCalls, run.failedTools);
    }
  }
  return Array.from(groups, ([label, { durations, ...rest }]) => ({
    label,
    ...rest,
    count: rest.runs.length,
    completed: durations.length,
    ...distribution(durations),
    // A single task can use several tools. Model usage belongs to the task, not each tool.
    ...(dimension === 'tool'
      ? { costs: [], tokens: null, toResult: null, closing: null, changed: 0, verified: 0 }
      : { ...usage(rest.runs), ...effortSummary(rest.runs) })
  })).sort((a, b) =>
    dimension === 'period' ? a.label!.localeCompare(b.label!) : (b.p95Ms ?? -1) - (a.p95Ms ?? -1)
  );
}

export function periodCounts(report: MonitorPerformance, hourly: boolean) {
  const periods = new Map<
    string,
    { succeeded: number; failed: number; canceled: number; running: number }
  >();
  const bucket = (iso: string) => {
    const key = timeKey(iso, hourly);
    const counts = periods.get(key) ?? { succeeded: 0, failed: 0, canceled: 0, running: 0 };
    periods.set(key, counts);
    return counts;
  };
  const start = new Date(report.since);
  const end = Date.parse(report.generatedAt);
  // An unloaded day has unknown counts. Only fill gaps after reaching the oldest page.
  if (
    !report.nextCursor &&
    !report.truncated &&
    end >= start.getTime() &&
    end - start.getTime() <= (hourly ? 2 : 31) * 86_400_000
  ) {
    for (
      ;
      start.getTime() < end;
      hourly ? start.setHours(start.getHours() + 1) : start.setDate(start.getDate() + 1)
    )
      bucket(start.toISOString());
    bucket(report.generatedAt);
  }
  for (const { createdAt, status } of report.runs) {
    const counts = bucket(createdAt);
    counts[
      status === 'succeeded' || status === 'failed' || status === 'canceled' ? status : 'running'
    ]++;
  }
  return Array.from(periods, ([label, counts]) => ({
    label,
    ...counts,
    count: counts.succeeded + counts.failed + counts.running + counts.canceled
  })).sort((a, b) => a.label.localeCompare(b.label));
}
