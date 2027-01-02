/** What the status row above the composer summarizes: one checklist and the collaborating members. */
import { planSummary } from '@keeco/components/advanced/conversation/dsh/plan-summary';
import { record } from './callPresentation';
import type { CollaborationTask } from './collaborationTasks';
import type { MemberActivityRow } from './CollaborationActivity';
import type { SessionItemView } from './types';

export interface PlanStep {
  text: string;
  status: string;
}

export type PlanState = 'running' | 'pending' | 'completed' | 'incomplete';

export interface PlanStatus {
  itemId: string;
  /** What the checklist sets out to do, when the plan states it. */
  objective: string | undefined;
  steps: readonly PlanStep[];
  done: number;
  total: number;
  state: PlanState;
  /** Its run is still working, as opposed to summarizing the run that just ended. */
  live: boolean;
}

const runOf = (item: SessionItemView) => String(record(item.payload)?.runId ?? '');

function planSteps(item: SessionItemView): PlanStep[] | null {
  const payload = record(item.payload);
  // Goals have their own pane; only a checklist with steps is summarized here.
  if (item.kind !== 'plan' || !payload || payload.goalId || !Array.isArray(payload.steps))
    return null;
  const steps = payload.steps.flatMap((step) => {
    const fields = record(step);
    return typeof fields?.text === 'string'
      ? [{ text: fields.text, status: String(fields.status ?? '') }]
      : [];
  });
  return steps.length ? steps : null;
}

/**
 * The checklist the status row shows for `items` in display order.
 *
 * While a run is working, only that run's checklist counts: a new request that has not
 * published one yet must not borrow the previous request's summary. Once nothing runs, the
 * last run's checklist stays as its summary, whatever the earlier runs planned.
 */
export function planStatus(
  items: readonly SessionItemView[],
  liveRunId?: string | undefined
): PlanStatus | null {
  interface Plan {
    item: SessionItemView;
    steps: PlanStep[];
    runId: string;
  }
  const plans: Plan[] = [];
  // Projected streams signal a working run by the item status before `liveRun` is known.
  // A checklist's own process reads "running" while steps remain, even after its run stopped:
  // only its recorded status counts, and a settled run is never working.
  const working = new Set<string>();
  const settled = new Set<string>();
  for (const item of items) {
    const payload = record(item.payload);
    const runId = runOf(item);
    const running =
      payload?.status === 'running' || (item.kind !== 'plan' && item.process?.status === 'running');
    if (runId && payload?.lastEventType === 'run.settled') settled.add(runId);
    else if (runId && running) working.add(runId);
    const steps = planSteps(item);
    if (steps) plans.push({ item, steps, runId });
  }
  if (!plans.length) return null;
  const summary = ({ item, steps }: Plan, live: boolean): PlanStatus => {
    const { done, total } = planSummary(steps);
    const stated = record(item.payload);
    const objective = [stated?.text, stated?.objective, stated?.summary].find(
      (value) => typeof value === 'string' && value.trim()
    );
    return {
      itemId: item.itemId,
      objective: typeof objective === 'string' ? objective : undefined,
      steps,
      done,
      total,
      state:
        done === total
          ? 'completed'
          : !live
            ? 'incomplete'
            : steps.some((step) => step.status === 'in_progress')
              ? 'running'
              : 'pending',
      live
    };
  };
  let current: Plan | undefined;
  for (const plan of plans) {
    if (
      plan.runId &&
      !settled.has(plan.runId) &&
      (liveRunId ? plan.runId === liveRunId : working.has(plan.runId))
    )
      current = plan;
  }
  if (current) return summary(current, true);
  if (liveRunId && !settled.has(liveRunId)) return null;
  const last = plans.at(-1)!;
  for (let index = items.length - 1; index >= 0; index--) {
    const payload = record(items[index]?.payload);
    if (payload?.lastEventType !== 'run.settled') continue;
    const settled = String(payload.runId ?? '');
    // The last run planned nothing, so the checklist before it is not its result.
    return !settled || settled === last.runId ? summary(last, false) : null;
  }
  return summary(last, false);
}

export type ActivityState = 'running' | 'failed' | 'waiting' | 'stopped' | 'completed';

export interface ActivityStatus {
  state: ActivityState;
  /** Members in the state the capsule names; every member once none needs attention. */
  count: number;
  /** Up to three members for the stacked faces: working ones first, then the most recent. */
  faces: readonly MemberActivityRow[];
}

const ACTIVITY_STATES: Record<string, ActivityState> = {
  running: 'running',
  dispatched: 'running',
  pending: 'running',
  invalid: 'failed',
  failed: 'failed',
  waiting_question: 'waiting',
  awaiting_resolution: 'waiting',
  canceled: 'stopped',
  cancelled: 'stopped',
  settled: 'completed',
  succeeded: 'completed'
};

export function activityState(status: string): ActivityState | undefined {
  return ACTIVITY_STATES[status];
}

/** Delegations that are not agent members (graph participants, older records) still count as work. */
export function taskRows(tasks: readonly CollaborationTask[]): MemberActivityRow[] {
  return tasks.map((task) => ({
    key: `task:${task.id}`,
    name: '',
    source: '',
    task: task.title,
    status: task.resultValid === false ? 'invalid' : task.state
  }));
}

/** How the activity capsule reads for the collaborating members `memberActivityRows` listed. */
export function activityStatus(rows: readonly MemberActivityRow[]): ActivityStatus | null {
  if (!rows.length) return null;
  // Only members have a face; tasks without one are counted but not stacked.
  const members = rows.filter((row) => row.name);
  const inState = (state: ActivityState) =>
    rows.filter((row) => activityState(row.status) === state);
  const running = inState('running').length;
  const failed = inState('failed').length;
  const waiting = inState('waiting').length;
  const stopped = inState('stopped').length;
  const state: ActivityState = running
    ? 'running'
    : failed
      ? 'failed'
      : waiting
        ? 'waiting'
        : stopped && stopped === rows.length
          ? 'stopped'
          : 'completed';
  const recency = (row: MemberActivityRow) => row.endedAt ?? row.startedAt ?? 0;
  const order = (row: MemberActivityRow) => activityState(row.status) ?? 'completed';
  return {
    state,
    count: state === 'completed' ? rows.length : inState(state).length,
    faces: members
      .map((row, index) => ({ row, index }))
      .sort(
        (left, right) =>
          Number(order(left.row) !== 'running') - Number(order(right.row) !== 'running') ||
          recency(right.row) - recency(left.row) ||
          left.index - right.index
      )
      .slice(0, 3)
      .map(({ row }) => row)
  };
}
