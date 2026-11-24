import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
import {
  historyContentDigest,
  executionValueDigest,
  legacyToolEvidence,
  nativeToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  sessionGoalCompletionReportSchema,
  type SessionGoalCompletion,
  type SessionGoalAttention
} from '@keeco/contracts';
import {
  effectiveRole,
  privateCalendarOwner,
  roleAllows,
  readingPositionOf,
  goalCompletionEvidence,
  type SessionStore,
  type SessionGoalStore,
  type SessionAdmissionStore,
  type SessionDelegationStore
} from '@keeco/plugins/sessions';
import type { RunFacts } from './session-advance.js';

/** Converge a committed finish receipt, before input settlement removes the
 * scheduler's recovery work. A successful turn alone never completes a goal. */
export async function reconcileSessionGoalCompletion(options: {
  store: SessionStore;
  goals: SessionGoalStore;
  currentCodingSource?: (
    actor: { tenantId: string; userId: string },
    session: string,
    root: string,
    execution: string,
    digest: string
  ) => Promise<boolean>;
  admission: SessionAdmissionStore;
  delegations?: Pick<SessionDelegationStore, 'listDelegations'>;
  scope: { tenantId: string };
  sessionId: string;
  run: RunFacts;
  now: Date;
}): Promise<void> {
  const { store, goals, admission, scope, sessionId, run, now } = options;
  if (
    !['succeeded', 'failed', 'canceled'].includes(run.status) ||
    run.runRole === 'child' ||
    !run.answeringInputSeq
  )
    return;
  const [input] = await admission.listInputs(scope, sessionId, {
    afterSeq: run.answeringInputSeq - 1,
    limit: 1,
    withAuthorityCeiling: true
  });
  const claim = input?.claim as { claimedByRun?: unknown } | undefined;
  const fence = (
    input?.authorityCeiling as
      | {
          goalContinuation?: {
            goalId?: string;
            wake?: number;
            revision?: number;
            controlRevision?: number;
            policyRevision?: number;
          };
        }
      | undefined
  )?.goalContinuation;
  if (
    !input ||
    input.inputSeq !== run.answeringInputSeq ||
    input.kind !== 'advance' ||
    input.actorType !== 'service' ||
    input.actorId !== 'goal-continuation' ||
    claim?.claimedByRun !== run.runId ||
    !fence?.goalId
  )
    return;
  const goal = await goals.getGoal(scope, sessionId, fence.goalId);
  if (!goal?.authorization || !['active', 'budget_exhausted'].includes(goal.status)) return;
  if (
    run.status !== 'succeeded' &&
    !goal.authorization.companionPolicy &&
    !goal.authorization.calendarWatch
  )
    return;
  const session = await store.getSession(scope, sessionId);
  if (
    !session ||
    session.lifecycle !== 'open' ||
    session.dispatchPaused ||
    session.stopEpoch !== goal.stopEpoch ||
    (!goal.authorization.calendarWatch &&
      (session.controlRevision !== fence.controlRevision ||
        session.policyRevision !== fence.policyRevision ||
        session.nextInputSeq !== input.inputSeq + 1))
  )
    return;
  const members = await store.listMemberships(scope, sessionId);
  const owner = goal.authorization.principalId;
  const role = effectiveRole(members, 'human', owner);
  const position = readingPositionOf(session, members, 'human', owner);
  if (
    (goal.authorization.calendarWatch &&
      (session.ownerType !== 'human' || session.ownerId !== owner)) ||
    !role ||
    !roleAllows(role, 'input.submit') ||
    !position ||
    position.historyFromInputSeq > goal.authorization.sourceInputSeq
  )
    return;
  // Admission can run before the woken event commits. Never let completion
  // overtake that transaction or consume another wake's report.
  let woke = false;
  let afterSeq = -1;
  for (;;) {
    const batch = await store.listEvents(scope, sessionId, { afterSeq, limit: 200 });
    woke ||= batch.events.some((event) => {
      const payload = event.payload as { goalId?: string; inputId?: string; wake?: number } | null;
      return (
        event.type === 'goal.woken' &&
        payload?.goalId === goal.id &&
        payload.inputId === input.id &&
        payload.wake === fence.wake
      );
    });
    if (woke || batch.events.length < 200) break;
    afterSeq = batch.lastSeq;
  }
  if (!woke) throw new Error('goal_wake_receipt_pending');
  if (goal.authorization.calendarWatch) {
    const decision = goal.authorization.calendarDecision;
    if (
      !decision ||
      decision.phase !== 'admitted' ||
      decision.wake !== fence.wake ||
      goal.status !== 'active'
    )
      return;
    const cmd = decision.arguments;
    const receipt = run.nativeCalls?.find((call) => {
      if (
        run.executionKind !== 'harness' ||
        call.runId !== run.runId ||
        call.kind !== 'tool' ||
        call.providerOrTool !== 'agenda.events.update' ||
        call.dispatchState !== 'completed' ||
        call.receipt?.outcome !== 'succeeded' ||
        !call.intent?.arguments ||
        executionValueDigest(call.intent.arguments) !== executionValueDigest(cmd)
      )
        return false;
      const value = (
        call.receipt.result as
          | {
              value?: {
                event?: { id?: string; sourceId?: string; startsAt?: string; endsAt?: string };
                synchronization?: string;
              };
            }
          | undefined
      )?.value;
      const event = value?.event;
      return (
        value?.synchronization === 'complete' &&
        event?.id === cmd.eventId &&
        event.sourceId === cmd.sourceId &&
        Date.parse(event.startsAt ?? '') === Date.parse(cmd.changes.time.startsAt) &&
        Date.parse(event.endsAt ?? '') === Date.parse(cmd.changes.time.endsAt)
      );
    });
    // Accounting for an already settled write cannot grant another operation.
    // A changed session authority pauses the original goal, even after members return.
    const authorityChanged =
      session.controlRevision !== fence.controlRevision ||
      session.policyRevision !== fence.policyRevision ||
      !privateCalendarOwner(session, members, owner);
    const reason = authorityChanged
      ? 'calendar_watch_authority_changed'
      : receipt
        ? null
        : 'calendar_change_unconfirmed';
    const attention: SessionGoalAttention | null = reason
      ? { kind: 'blocked' as const, reason, occurredAt: now.toISOString() }
      : null;
    const status = attention ? ('paused' as const) : ('active' as const);
    const authorization = {
      ...goal.authorization,
      calendarDecision: {
        ...decision,
        phase: receipt ? ('applied' as const) : ('unconfirmed' as const),
        runId: run.runId,
        ...(receipt ? { receiptCallId: receipt.callId } : {})
      }
    };
    if (attention) delete authorization.calendarConflictDigest;
    const eventId = `goal:${goal.id}:calendar-result:${decision.revision}`;
    await goals.updateGoal(scope, sessionId, goal.id, {
      authorization,
      attention,
      status,
      nextWake: attention ? null : now,
      expectedRevision: goal.revision,
      now,
      sessionFence: {
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        stopEpoch: session.stopEpoch,
        nextInputSeq: session.nextInputSeq
      },
      event: {
        eventId,
        type: 'goal.updated',
        source: { kind: 'run', id: run.runId, eventId },
        actor: { type: 'service', id: 'goal-continuation' },
        audience: 'owner',
        itemId: `goal:${goal.id}`,
        payload: {
          goalId: goal.id,
          status,
          attention,
          runId: run.runId,
          calendarDecisionRevision: decision.revision,
          ...(receipt ? { receiptCallId: receipt.callId } : {}),
          sourceInputSeq: goal.authorization.sourceInputSeq
        },
        occurredAt: now
      }
    });
    return;
  }
  const pauseCompanion = async (kind: 'execution_failed' | 'blocked') => {
    if (!goal.authorization?.companionPolicy) return;
    const attention = {
      kind,
      reason: 'execution_unavailable' as const,
      occurredAt: now.toISOString()
    };
    const eventId = `goal:${goal.id}:attention:${run.runId}`;
    await goals.updateGoal(scope, sessionId, goal.id, {
      expectedRevision: goal.revision,
      status: 'paused',
      nextWake: null,
      attention,
      now,
      sessionFence: {
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        stopEpoch: session.stopEpoch,
        nextInputSeq: session.nextInputSeq
      },
      event: {
        eventId,
        type: 'goal.updated',
        source: { kind: 'run', id: run.runId, eventId },
        actor: { type: 'service', id: 'goal-continuation' },
        itemId: `goal:${goal.id}`,
        payload: {
          goalId: goal.id,
          status: 'paused',
          attention,
          sourceInputSeq: goal.authorization.sourceInputSeq
        },
        occurredAt: now
      }
    });
  };
  if (run.status !== 'succeeded') {
    await pauseCompanion('execution_failed');
    return;
  }
  const receipts = new Map<string, RunToolEvidence | null>();
  const aliases = new Map<string, RunToolEvidence | null>();
  const finishes: { callId: string; value: unknown; at: string }[] = [];
  for (const call of run.calls ?? []) {
    if ((run.executionKind != null && run.executionKind !== 'legacy') || call.runId !== run.runId)
      continue;
    // Preserve unsuccessful/non-tool exact identities too: aliases cannot
    // bypass the ledger's authoritative identity resolution.
    receipts.set(call.id, null);
    if (call.kind !== 'tool' || call.status !== 'succeeded') continue;
    const evidence = legacyToolEvidence(call);
    receipts.set(call.id, evidence);
    const alias = call.input['toolCallId'];
    if (typeof alias === 'string') aliases.set(alias, aliases.has(alias) ? null : evidence);
    if (call.capabilityId === 'agent.finish')
      finishes.push({ callId: call.id, value: call.result, at: call.updatedAt.toISOString() });
  }
  for (const call of run.nativeCalls ?? []) {
    if (run.executionKind !== 'harness' || call.runId !== run.runId) continue;
    receipts.set(call.callId, null);
    if (
      call.kind !== 'tool' ||
      call.dispatchState !== 'completed' ||
      call.receipt?.outcome !== 'succeeded'
    )
      continue;
    const value = (call.receipt.result as { value?: unknown } | undefined)?.value;
    const evidence = nativeToolEvidence({ callId: call.callId, tool: call.providerOrTool, value });
    receipts.set(call.callId, evidence);
    if (call.providerOrTool === 'agent.finish' && call.receiptRecordedAt)
      finishes.push({ callId: call.callId, value, at: call.receiptRecordedAt });
  }
  // The last finalization is authoritative; never fish an earlier success out
  // of a run that subsequently changed its conclusion.
  const finish = finishes.sort((a, b) => b.at.localeCompare(a.at))[0];
  const value = finish?.value as {
    status?: string;
    goalCompletion?: { report?: unknown; evidence?: unknown };
  } | null;
  if (value?.status === 'blocked') {
    await pauseCompanion('blocked');
    return;
  }
  if (!finish || value?.status !== 'completed') return;
  const parsed = sessionGoalCompletionReportSchema.safeParse(value.goalCompletion?.report);
  if (!parsed.success || parsed.data.objective !== goal.objective) return;
  let evidence;
  try {
    evidence = await goalCompletionEvidence(
      parsed.data,
      async (id) => {
        if (receipts.has(id)) return receipts.get(id) ?? null;
        return run.executionKind === 'harness'
          ? (receipts.get(`tool:${id}`) ?? null)
          : (aliases.get(id) ?? null);
      },
      options.currentCodingSource
        ? (root, id, digest) =>
            options.currentCodingSource!(
              { tenantId: scope.tenantId, userId: owner },
              sessionId,
              root,
              id,
              digest
            )
        : undefined
    );
  } catch {
    return;
  }
  // JSON-backed stores may reorder object keys; evidence identities, values,
  // purpose and array order remain authoritative.
  if (
    !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
      evidence,
      value.goalCompletion?.evidence
    )
  )
    return;
  // A root's finish does not settle work delegated to children or descendants.
  const delegated = (await options.delegations?.listDelegations(scope, sessionId)) ?? [];
  const descendants = new Set([run.runId]);
  for (let changed = true; changed;) {
    changed = false;
    for (const task of delegated) {
      if (!descendants.has(task.parentRunId)) continue;
      if (!['settled', 'failed', 'canceled'].includes(task.state)) return;
      if (task.childRunId && !descendants.has(task.childRunId)) {
        descendants.add(task.childRunId);
        changed = true;
      }
    }
  }
  const completion: SessionGoalCompletion = {
    kind: 'agent_reported',
    runId: run.runId,
    inputId: input.id,
    finishCallId: finish.callId,
    reportedAt: finish.at,
    objectiveDigest: historyContentDigest(goal.objective),
    report: parsed.data,
    evidence
  };
  const eventId = `goal:${goal.id}:completed:${run.runId}:${finish.callId}`;
  await goals.updateGoal(scope, sessionId, goal.id, {
    expectedRevision: goal.revision,
    status: 'complete',
    nextWake: null,
    attention: null,
    completion,
    now,
    sessionFence: {
      controlRevision: session.controlRevision,
      policyRevision: session.policyRevision,
      stopEpoch: session.stopEpoch,
      nextInputSeq: session.nextInputSeq
    },
    event: {
      eventId,
      type: 'goal.updated',
      source: { kind: 'run', id: run.runId, eventId },
      actor: { type: 'service', id: 'goal-continuation' },
      itemId: `goal:${goal.id}`,
      payload: {
        goalId: goal.id,
        status: 'complete',
        completion,
        attention: null,
        sourceInputSeq: goal.authorization.sourceInputSeq
      },
      occurredAt: now
    }
  });
}
