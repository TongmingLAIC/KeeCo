import type { ProductMetricName } from '@keeco/contracts';
import { reportProductMetric } from './rum';

type Store = Pick<Storage, 'getItem' | 'setItem'>;
type Kind = 'approval' | 'question' | 'attention';
type Observation = { key: string; kind: Kind; at: number; handled: boolean; runKey?: string };
type TaskOutcome = 'active' | 'succeeded' | 'failed' | 'canceled';
type TaskObservation = {
  key: string;
  runs: string[];
  currentRun: string;
  eligible: boolean;
  at: number;
  outcome: TaskOutcome | 'excluded';
  interventions: string[] | null;
  cancelRequested: boolean;
  abandoned: boolean;
  reportedProblem?: boolean;
};
const firstKey = 'keeco.product-first-message.v1';
const observationsKey = 'keeco.product-interventions.v1';
const tasksKey = 'keeco.product-tasks.v2';
const maxAge = 30 * 24 * 60 * 60 * 1000;

/** IDs stay in this tab solely to deduplicate observations; only counts and
 * durations leave it. Missing storage/transport never affects an operation. */
export function createProductMeasurements(options: {
  local: () => Store | undefined;
  tab: () => Store | undefined;
  now: () => number;
  emit: (name: ProductMetricName, value: number) => void;
}) {
  const safely = (action: () => void) => {
    try {
      action();
    } catch {
      /* best effort */
    }
  };
  const read = (): Observation[] => {
    const saved: unknown = JSON.parse(options.tab()?.getItem(observationsKey) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(
        (row): row is Observation =>
          row &&
          typeof row === 'object' &&
          typeof row.key === 'string' &&
          row.key.length <= 500 &&
          ['approval', 'question', 'attention'].includes(row.kind) &&
          Number.isFinite(row.at) &&
          row.at <= options.now() &&
          options.now() - row.at <= maxAge &&
          typeof row.handled === 'boolean' &&
          (row.runKey === undefined ||
            (typeof row.runKey === 'string' && row.runKey.length > 0 && row.runKey.length <= 500))
      )
      .slice(-512);
  };
  const save = (rows: Observation[]) => {
    const store = options.tab();
    if (!store) return false;
    store.setItem(observationsKey, JSON.stringify(rows.slice(-512)));
    return true;
  };
  const validKey = (key: unknown): key is string =>
    typeof key === 'string' && key.length > 0 && key.length <= 500;
  const readTasks = (): TaskObservation[] => {
    const saved: unknown = JSON.parse(options.tab()?.getItem(tasksKey) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(
        (row): row is TaskObservation =>
          row &&
          typeof row === 'object' &&
          validKey(row.key) &&
          Array.isArray(row.runs) &&
          row.runs.length > 0 &&
          row.runs.length <= 128 &&
          row.runs.every(validKey) &&
          validKey(row.currentRun) &&
          row.runs.includes(row.currentRun) &&
          typeof row.eligible === 'boolean' &&
          Number.isFinite(row.at) &&
          row.at <= options.now() &&
          options.now() - row.at <= maxAge &&
          ['active', 'succeeded', 'failed', 'canceled', 'excluded'].includes(row.outcome) &&
          (row.interventions === null ||
            (Array.isArray(row.interventions) &&
              row.interventions.length <= 512 &&
              row.interventions.every(
                (key: unknown) => typeof key === 'string' && key.length <= 520
              ))) &&
          typeof row.cancelRequested === 'boolean' &&
          typeof row.abandoned === 'boolean' &&
          (row.reportedProblem === undefined || typeof row.reportedProblem === 'boolean')
      )
      .slice(-128);
  };
  const saveTasks = (rows: TaskObservation[]) => {
    const store = options.tab();
    if (!store) return false;
    store.setItem(tasksKey, JSON.stringify(rows.slice(-128)));
    return true;
  };
  const taskActive = (key: string) => {
    if (!validKey(key)) return;
    const rows = readTasks();
    if (rows.some((row) => row.runs.includes(key))) return;
    saveTasks([
      ...rows,
      {
        key,
        runs: [key],
        currentRun: key,
        eligible: false,
        at: options.now(),
        outcome: 'active',
        interventions: [],
        cancelRequested: false,
        abandoned: false
      }
    ]);
  };
  const abandoned = (row: TaskObservation): boolean =>
    row.outcome === 'canceled' && row.cancelRequested && !row.abandoned;
  const excludeTask = (key: string) => {
    if (!validKey(key)) return;
    taskActive(key);
    const rows = readTasks();
    const row = rows.find((entry) => entry.runs.includes(key));
    if (row && row.outcome === 'active') {
      row.outcome = 'excluded';
      saveTasks(rows);
    }
  };
  return {
    eligibleTask: (key: string) =>
      safely(() => {
        const rows = readTasks();
        const row = rows.find((entry) => entry.runs.includes(key));
        if (row && row.outcome === 'active' && !row.eligible) {
          row.eligible = true;
          saveTasks(rows);
        }
      }),
    excludeTask: (key: string) => safely(() => excludeTask(key)),
    /** Only server-verified question continuations may join successive runs. */
    continueTask: (parent: string, child: string) =>
      safely(() => {
        if (!validKey(parent) || !validKey(child) || parent === child) return;
        const rows = readTasks();
        const previous = rows.find((row) => row.runs.includes(parent));
        if (previous?.outcome === 'excluded') return excludeTask(child);
        if (!previous || previous.outcome !== 'active' || previous.runs.includes(child)) return;
        const next = rows.find((row) => row.runs.includes(child));
        if (next && next.outcome !== 'active') return;
        const runs = [...new Set([...previous.runs, ...(next?.runs ?? [child])])];
        if (runs.length > 128) {
          excludeTask(parent);
          excludeTask(child);
          return;
        }
        previous.runs = runs;
        previous.currentRun = next?.currentRun ?? child;
        if (next) {
          previous.eligible ||= next.eligible;
          const merged =
            previous.interventions !== null && next.interventions !== null
              ? [...new Set([...previous.interventions, ...next.interventions])]
              : null;
          previous.interventions = merged && merged.length <= 512 ? merged : null;
          previous.cancelRequested ||= next.cancelRequested;
        }
        saveTasks(rows.filter((row) => row !== next));
      }),
    /** Only a run seen active in this tab enters the cohort. Historical terminal
     * snapshots, individual model/tool failures and disappearing UI are not outcomes. */
    task: (key: string, outcome: TaskOutcome) =>
      safely(() => {
        if (outcome === 'active') return taskActive(key);
        const rows = readTasks();
        const row = rows.find((entry) => entry.currentRun === key);
        if (!row || row.outcome !== 'active' || !row.eligible) return;
        row.outcome = outcome;
        row.abandoned = abandoned(row);
        if (!saveTasks(rows)) return;
        options.emit(`task_${outcome}`, 1);
        if (row.interventions === null) options.emit('task_interventions_unavailable', 1);
        else options.emit('task_interventions', row.interventions.length);
        if (row.abandoned) options.emit('task_abandoned', 1);
      }),
    taskCancelAccepted: (key: string) =>
      safely(() => {
        const rows = readTasks();
        const row = rows.find((entry) => entry.currentRun === key);
        if (!row) return;
        row.cancelRequested = true;
        const emitAbandoned = abandoned(row);
        row.abandoned ||= emitAbandoned;
        if (saveTasks(rows) && emitAbandoned) options.emit('task_abandoned', 1);
      }),
    /** Acknowledged negative feedback on the final reply is a follow-up signal,
     * not proof that the authority's successful execution was falsely reported. */
    taskProblemReported: (key: string) =>
      safely(() => {
        const rows = readTasks();
        const row = rows.find((entry) => entry.currentRun === key);
        if (!row || !row.eligible || row.outcome !== 'succeeded' || row.reportedProblem) return;
        row.reportedProblem = true;
        if (saveTasks(rows)) options.emit('task_succeeded_reported_problem', 1);
      }),
    beginVisit: () =>
      safely(() => {
        const store = options.local();
        if (store && !store.getItem(firstKey))
          store.setItem(firstKey, JSON.stringify({ at: options.now(), sent: false }));
      }),
    firstMessageAccepted: () =>
      safely(() => {
        const store = options.local();
        const first = JSON.parse(store?.getItem(firstKey) ?? 'null') as {
          at?: unknown;
          sent?: unknown;
        } | null;
        if (!store || first?.sent !== false || typeof first.at !== 'number') return;
        const elapsed = options.now() - first.at;
        if (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > maxAge) return;
        store.setItem(firstKey, JSON.stringify({ at: first.at, sent: true }));
        options.emit('first_message_ms', elapsed);
      }),
    begin: (kind: Kind, key: string, runKey?: string) =>
      safely(() => {
        if (!key || key.length > 500) return;
        const rows = read();
        const existing = rows.find((row) => row.key === key && row.kind === kind);
        const row: Observation = existing ?? { key, kind, at: options.now(), handled: false };
        const associate = kind !== 'attention' && validKey(runKey) && !row.runKey;
        if (associate) row.runKey = runKey;
        if (!existing) rows.push(row);
        if (!save(rows)) return;
        if (!existing) options.emit(kind === 'attention' ? 'attention_opened' : `${kind}_shown`, 1);
        if (associate) {
          taskActive(runKey);
          const tasks = readTasks();
          const task = tasks.find(
            (entry) => entry.runs.includes(runKey) && entry.outcome === 'active'
          );
          if (
            task &&
            task.interventions !== null &&
            !task.interventions.includes(`${kind}:${key}`)
          ) {
            if (task.interventions.length === 512) task.interventions = null;
            else task.interventions.push(`${kind}:${key}`);
            saveTasks(tasks);
          }
        }
      }),
    handled: (kind: Kind, key: string) =>
      safely(() => {
        const rows = read();
        const row = rows.find((entry) => entry.key === key && entry.kind === kind);
        if (!row || row.handled) return;
        row.handled = true;
        if (!save(rows)) return;
        options.emit(`${kind}_handled`, 1);
        if (kind !== 'attention') options.emit(`${kind}_wait_ms`, options.now() - row.at);
      })
  };
}

export const productMeasurements = createProductMeasurements({
  local: () => (typeof window === 'undefined' ? undefined : window.localStorage),
  tab: () => (typeof window === 'undefined' ? undefined : window.sessionStorage),
  now: () => Date.now(),
  emit: reportProductMetric
});
