import { productMeasurements } from '@keeco/shared/telemetry/product';
import { observeInputRun, taskOrigin } from '../plugins/sessionTelemetry';
import type { SessionViewState } from './sessionReducer';

/** The displayed final reply may be a model-message row. Its explicit run link
 * must resolve to the successful canonical run projection in the same session. */
export function completedReplyRun(
  state: SessionViewState,
  reply: SessionViewState['items'][string]
): string | undefined {
  if (state.status !== 'ready' || state.connection === 'revoked' || reply.kind !== 'agent_message')
    return;
  const runId = (reply.payload as { runId?: unknown } | null)?.runId;
  if (typeof runId !== 'string') return;
  const expectedId = `run:${runId}`;
  const matches = (item: SessionViewState['items'][string]) => {
    const value = item.payload as { runId?: unknown; status?: unknown } | null;
    return (
      item.sessionId === reply.sessionId &&
      item.itemId === expectedId &&
      (item.kind === 'agent_message' || item.kind === 'notice') &&
      value?.runId === runId &&
      value.status === 'succeeded'
    );
  };
  const direct = state.items[expectedId];
  if (direct && direct.itemId === expectedId) return matches(direct) ? runId : undefined;
  return Object.values(state.items).some(matches) ? runId : undefined;
}

/** Consume canonical run projections only. A tool/model message can finish or
 * fail while its task keeps running, so it cannot settle a task measurement. */
export function observeProductTasks(
  state: SessionViewState,
  measurements: Pick<
    typeof productMeasurements,
    'task' | 'continueTask' | 'excludeTask' | 'eligibleTask'
  > = productMeasurements
): void {
  if (state.status !== 'ready' || state.connection === 'revoked') return;
  const continuations: { parent: string; child: string; questionId: string }[] = [];
  const backgroundRuns = new Set<string>();
  const backgroundInputIds = new Set<string>();
  const ordinaryInputIds = new Set<string>();
  const ordinaryRuns = new Set<string>();
  for (const item of Object.values(state.items)) {
    if (!item.itemId.startsWith('input:')) continue;
    const value = item.payload as {
      origin?: unknown;
      runId?: unknown;
      targetRunId?: unknown;
      continuationRunId?: unknown;
      questionId?: unknown;
    } | null;
    const child = typeof value?.runId === 'string' ? value.runId : value?.targetRunId;
    if (
      [
        'goal-continuation',
        // Tolerates history written by the retired companion layer.
        'companion-greeting',
        'task-handoff'
      ].includes(String(value?.origin)) ||
      taskOrigin(value?.origin) === 'background'
    ) {
      backgroundInputIds.add(item.itemId.slice('input:'.length));
      if (typeof child === 'string') backgroundRuns.add(child);
    } else if (
      item.kind === 'user_message' &&
      (!value?.origin ||
        value.origin === 'question-answer' ||
        taskOrigin(value.origin) === 'ordinary')
    ) {
      ordinaryInputIds.add(item.itemId.slice('input:'.length));
      if (typeof child === 'string') {
        ordinaryRuns.add(child);
        observeInputRun(item.sessionId, item.itemId.slice('input:'.length), child);
      }
    }
    if (typeof child !== 'string') continue;
    if (
      value?.origin === 'question-answer' &&
      typeof value.continuationRunId === 'string' &&
      typeof value.questionId === 'string'
    )
      continuations.push({ parent: value.continuationRunId, child, questionId: value.questionId });
  }
  // Admission provides this lineage; never group by text, timestamps or merely
  // sharing a conversation. Follow-up answers may create a fresh execution run.
  for (const input of [...state.inputs].sort((a, b) => a.inputSeq - b.inputSeq)) {
    const claim = input.claim as { claimedByRun?: unknown; adoptedByRun?: unknown } | null;
    const boundRun = input.targetRunId ?? claim?.claimedByRun ?? claim?.adoptedByRun;
    if (typeof boundRun === 'string') observeInputRun(state.session?.id, input.id, boundRun);
    if (backgroundInputIds.has(input.id) && typeof boundRun === 'string')
      backgroundRuns.add(boundRun);
    if (ordinaryInputIds.has(input.id) && typeof boundRun === 'string') ordinaryRuns.add(boundRun);
    if (input.questionContinuation && typeof boundRun === 'string')
      continuations.push({
        parent: input.questionContinuation.runId,
        child: boundRun,
        questionId: input.questionContinuation.questionId
      });
  }
  // Keep verified relationships from both admission claims and durable input
  // projections. Completed inputs can leave pending-only detail later.
  for (const key of backgroundRuns) measurements.excludeTask(key);
  for (const edge of continuations) measurements.continueTask(edge.parent, edge.child);
  const live = state.liveRun as { runId?: unknown; status?: unknown } | null;
  if (
    typeof live?.runId === 'string' &&
    ['pending', 'running', 'canceling'].includes(String(live.status))
  )
    if (!backgroundRuns.has(live.runId)) measurements.task(live.runId, 'active');
  // A late-opening view without the input's origin cannot classify this work.
  // Keep it out of the outcome sample until the authority supplies that evidence.
  for (const key of ordinaryRuns) measurements.eligibleTask(key);
  for (const item of Object.values(state.items)) {
    const payload = item.payload as {
      runId?: unknown;
      status?: unknown;
      lastEventType?: unknown;
    } | null;
    if (!payload || typeof payload.runId !== 'string') continue;
    if (backgroundRuns.has(payload.runId)) continue;
    if (item.kind !== 'agent_message' && item.kind !== 'notice') continue;
    if (item.itemId !== `run:${payload.runId}`) continue;
    // Snapshot rows use canonical IDs; settlement tags are not required in an
    // older snapshot. Arbitrary notice IDs and model-call rows are excluded.
    const status = payload.status;
    if (
      status === 'succeeded' &&
      Object.values(state.items).some((question) => {
        if (question.kind !== 'question') return false;
        const value = question.payload as {
          questionId?: unknown;
          askedByRun?: unknown;
          blocking?: unknown;
          responseMode?: unknown;
        } | null;
        // Successful question-only runs remain an unfinished task until the
        // authoritative continuation finishes; answering alone is not completion.
        return (
          value !== null &&
          value.askedByRun === payload.runId &&
          (value.blocking === 'run' || value.responseMode === 'respond') &&
          !continuations.some(
            (edge) => edge.questionId === value.questionId && edge.child === payload.runId
          )
        );
      })
    )
      continue;
    if (status === 'succeeded' || status === 'failed') measurements.task(payload.runId, status);
    else if (status === 'canceled' || status === 'cancelled')
      measurements.task(payload.runId, 'canceled');
  }
}
