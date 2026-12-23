import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { sessionGoalCompletionReportSchema } from '@keeco/contracts';
import type { SessionGoalCompletionReport, SessionGoalCompletionEvidence } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import {
  executionValueDigest,
  historyContentDigest,
  SqliteRunStore,
  type CallRecord
} from '@keeco/agent-runtime';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  SessionGoalContinuation,
  type CreateGoalInput,
  type SessionDelegationRecord,
  type SessionAdmissionRunPort,
  openSqliteSessionStore
} from '@keeco/session';
import { SessionAdvance, type RunFacts } from '@keeco/execution-plane';
import { reconcileSessionGoalCompletion } from '../packages/execution-plane/src/session-goal-completion.js';
import {
  createGoalCompletionPreflight,
  goalAttachmentFacts,
  goalCompletionScope
} from '../packages/execution-plane/src/goal-completion-preflight.js';
import { goalCompletionEvidence } from '../packages/plugins/src/modules/sessions/goal-completion-evidence.js';
import { localSessionAdmission } from './helpers/local-stores.js';

it('keeps an unavailable Git preview as observation without rejecting valid staging metadata', async () => {
  const report = {
    objective: 'Check repository state',
    summary: 'Checked repository state',
    criteria: [{ requirement: 'Commit is ready', callIds: ['review'] }]
  };
  const receipt = (value: object) => async () => ({
    callId: 'review',
    tool: 'git.review',
    arguments: null,
    result: { encoding: 'stored-json' as const, content: JSON.stringify(value) }
  });
  const unavailable = receipt({
    revision: 'a'.repeat(64),
    paths: [],
    unavailableReason: 'No staged files',
    reviewScope: 'metadata',
    patchIncluded: false
  });
  await expect(goalCompletionEvidence(report, unavailable)).rejects.toThrow(
    'goal_completion_evidence_failed'
  );
  await expect(
    goalCompletionEvidence(
      {
        ...report,
        criteria: [
          {
            requirement: 'No commit preview was available',
            callIds: ['review'],
            purpose: 'observation'
          }
        ]
      },
      unavailable
    )
  ).resolves.toEqual([expect.objectContaining({ purpose: 'observation' })]);
  await expect(
    goalCompletionEvidence(
      report,
      receipt({
        revision: 'b'.repeat(64),
        stagePaths: ['task.ts'],
        unstagePaths: [],
        reviewScope: 'metadata',
        patchIncluded: false
      })
    )
  ).resolves.toEqual([expect.objectContaining({ tool: 'git.review' })]);
});

it('keeps a subtask or consultation report as observation, never as verification', async () => {
  const report = (purpose?: 'observation') => ({
    objective: 'Write the report',
    summary: 'Wrote and reviewed the report',
    criteria: [
      { requirement: 'Figures agree', callIds: ['review'], ...(purpose ? { purpose } : {}) }
    ]
  });
  for (const tool of [
    'session.delegations',
    'session.member.result',
    'catalog.result',
    'agent.executePlan'
  ]) {
    const read = async () => ({
      callId: 'review',
      tool,
      arguments: null,
      result: {
        encoding: 'stored-json' as const,
        content: JSON.stringify(
          tool === 'agent.executePlan'
            ? {
                status: 'succeeded',
                nodes: [{ operation: 'session.member.result' }],
                result: 'No issues'
              }
            : { delegations: [{ state: 'settled', result: 'No issues' }] }
        )
      }
    });
    await expect(goalCompletionEvidence(report(), read)).rejects.toThrow('purpose=observation');
    await expect(goalCompletionEvidence(report('observation'), read)).resolves.toMatchObject([
      { tool, purpose: 'observation' }
    ]);
  }
  await expect(
    goalCompletionEvidence(report(), async (callId) => ({
      callId,
      tool: 'agent.executePlan',
      arguments: null,
      result: {
        encoding: 'stored-json',
        content: JSON.stringify({
          status: 'succeeded',
          nodes: [{ operation: 'session.resource.read' }],
          result: { text: 'ok' }
        })
      }
    }))
  ).resolves.toMatchObject([{ tool: 'agent.executePlan' }]);
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const idle: SessionAdmissionRunPort = {
  ownsExecution: async () => true,
  liveRootExists: async () => false,
  targetRun: async () => null,
  liveRunIds: async () => [],
  latestMainlineStatus: async () => null,
  liveRootRun: async () => null,
  mainlineRun: async () => null,
  liveRuns: async () => [],
  inputRun: async () => null,
  sessionHasLiveRuns: async () => false
};
async function fixture(
  sqlite = false,
  request: Partial<Pick<CreateGoalInput, 'objective' | 'acceptance' | 'execution'>> = {}
) {
  const core = createMemorySessionCore();
  let db: SqliteDatabase | undefined;
  let path = '';
  if (sqlite) {
    const root = await mkdtemp(join(tmpdir(), 'keeco-goal-completion-'));
    path = join(root, 'state.db');
    db = await SqliteDatabase.open(path);
    cleanup.push(async () => {
      await db!.close();
      await rm(root, { recursive: true, force: true });
    });
  }
  const store = db ? await openSqliteSessionStore(db) : new InMemorySessionStore(core);
  if (db) await SqliteRunStore.open(db);
  const admission = db ? localSessionAdmission(db, idle) : new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() },
    actor = { type: 'human' as const, id: newEntityId() };
  const runId = newEntityId();
  const service = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async (input) => {
        if (db) await insertLedgerRun(db, input.sessionId, runId);
        return { outcome: 'created', runId };
      },
      cancelRun: async () => true
    }
  });
  const engine = new SessionGoalContinuation({
    store,
    goals: store,
    sessions: service
  });
  const draft = await service.createDraft(scope.tenantId, actor);
  const source = await service.submit(scope, actor, {
    submissionToken: draft.submissionToken,
    kind: 'context',
    text: request.objective ?? '实现并验证目标'
  });
  if (!source.ok) throw Error(source.message);
  const sessionId = source.sessionId;
  const goal = await engine.createGoal(scope, sessionId, {
    goalId: newEntityId(),
    actor,
    objective: '实现并验证目标',
    now: new Date(),
    nextWake: new Date(),
    stopEpoch: 0,
    quota: { maxWakes: 1 },
    ...request
  });
  expect((await engine.wakeDue())[0]?.outcome).toBe('woken');
  const input = (await admission.listInputs(scope, sessionId)).at(-1)!;
  const result = { exitCode: 0, stdout: 'checks passed' };
  const evidence: SessionGoalCompletionEvidence[] = [
    {
      callId: 'tool:check',
      tool: 'project.process.run',
      resultDigest: historyContentDigest(JSON.stringify(result))
    }
  ];
  const report: SessionGoalCompletionReport = {
    objective: goal.objective,
    summary: '实现并检查通过。',
    criteria: [{ requirement: '实现并通过检查', callIds: ['check'] }]
  };
  const at = new Date().toISOString();
  const run: RunFacts = {
    runId,
    runRole: 'root',
    executionKind: 'harness',
    status: 'succeeded',
    failure: null,
    output: '完成',
    answeringInputSeq: input.inputSeq,
    sourceInputSeq: 1,
    nativeCalls: [
      {
        runId,
        attemptId: 'attempt',
        kind: 'tool',
        callId: 'tool:check',
        providerOrTool: 'project.process.run',
        dispatchState: 'completed',
        receiptRecordedAt: at,
        receipt: { outcome: 'succeeded', result: { value: result } }
      },
      {
        runId,
        attemptId: 'attempt',
        kind: 'tool',
        callId: 'tool:finish',
        providerOrTool: 'agent.finish',
        dispatchState: 'completed',
        receiptRecordedAt: at,
        receipt: {
          outcome: 'succeeded',
          result: {
            value: { status: 'completed', summary: '完成', goalCompletion: { report, evidence } }
          }
        }
      }
    ]
  };
  const reconcile = (facts = run) =>
    reconcileSessionGoalCompletion({
      store,
      goals: store,
      admission,
      scope,
      sessionId,
      run: facts,
      now: new Date()
    });
  return {
    store,
    admission,
    service,
    engine,
    scope,
    actor,
    sessionId,
    input,
    goal,
    run,
    reconcile,
    db,
    path,
    report,
    evidence
  };
}

it.each([
  'accept',
  'revise',
  'partial',
  'mismatched',
  'absent',
  'extra',
  'duplicate choice',
  'duplicate reason',
  'truncated',
  'tool-call'
] as const)(
  'requires an independent acceptance receipt for this exact finish (%s)',
  async (mode) => {
    const f = await fixture(true, {
      acceptance: { purpose: 'verification', attachments: [], semanticReview: true }
    });
    const review = { decisionId: newEntityId(), modelCallId: 'dsh:session:review:11' };
    const malformed: Partial<Record<typeof mode, string>> = {
      partial: '{"choice":"accept"',
      'duplicate choice': '{"choice":"revise","choi\\u0063e":"accept","reason":"checked"}',
      'duplicate reason': '{"choice":"accept","reason":"revise","reason":"checked"}'
    };
    const finish = f.run.nativeCalls![1]!;
    const { value } = finish.receipt!.result as {
      value: { goalCompletion: Record<string, unknown> };
    };
    value.goalCompletion.review = review;
    value.goalCompletion.reviewDigest = executionValueDigest({
      ...review,
      runId: f.run.runId,
      callId: finish.callId,
      summary: mode === 'mismatched' ? 'different' : '完成',
      report: f.report,
      evidence: f.evidence
    });
    await f.reconcile(
      mode === 'absent'
        ? f.run
        : {
            ...f.run,
            nativeCalls: [
              ...f.run.nativeCalls!,
              {
                runId: f.run.runId,
                attemptId: 'review',
                callId: review.modelCallId,
                providerOrTool: 'fixture',
                kind: 'model',
                dispatchState: 'completed',
                requestPurpose: 'tool-review',
                receipt: {
                  outcome: 'succeeded',
                  result: {
                    finish: { kind: mode === 'truncated' ? 'max-tokens' : 'stop' },
                    toolCalls:
                      mode === 'tool-call'
                        ? [{ id: 'late', name: 'unexpected', arguments: '{}' }]
                        : [],
                    text:
                      malformed[mode] ??
                      JSON.stringify({
                        choice: mode === 'revise' ? 'revise' : 'accept',
                        ...(mode === 'extra' ? { approval: true } : {}),
                        reason: 'Checked "A: page 2" and "B: page 2".'
                      })
                  }
                }
              }
            ]
          }
    );
    const updated = await f.store.getGoal(f.scope, f.sessionId, f.goal.id);
    if (mode === 'accept')
      expect(updated?.completion).toMatchObject({ reviewDecisionId: review.decisionId });
    else expect(updated?.completion).toBeNull();
  }
);

it.each([
  'matching',
  'different event',
  'different arguments',
  'missing receipt',
  'not read back',
  'authority changed before write',
  'authority changed after write',
  'authority changed before admission'
] as const)('records a calendar decision only from the bound write receipt (%s)', async (mode) => {
  const f = await fixture(true);
  const goal = (await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!;
  const sourceId = newEntityId(),
    eventId = newEntityId(),
    peerId = newEntityId();
  const revisionAt = '2026-11-01T00:00:00.000Z';
  const time = {
    kind: 'timed' as const,
    startsAt: '2026-12-01T06:00:00.000Z',
    endsAt: '2026-12-01T07:00:00.000Z',
    timeZone: 'Asia/Shanghai'
  };
  const cmd = { eventId, sourceId, expectedRevisionAt: revisionAt, changes: { time } };
  const session = (await f.store.getSession(f.scope, f.sessionId))!;
  const pending = mode === 'authority changed before admission';
  await f.store.updateGoal(f.scope, f.sessionId, goal.id, {
    expectedRevision: goal.revision,
    now: new Date(),
    status: 'active',
    nextWake: new Date(0),
    authorization: {
      ...goal.authorization!,
      calendarWatch: [
        { todoId: newEntityId(), eventId },
        { todoId: newEntityId(), eventId: peerId }
      ],
      calendarDecision: {
        phase: pending ? 'pending' : 'admitted',
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        revision: 1,
        wake: 1,
        arguments: cmd,
        peer: {
          eventId: peerId,
          sourceId,
          revisionAt,
          startsAt: time.startsAt,
          endsAt: time.endsAt
        }
      }
    }
  });
  const changed = mode.startsWith('authority changed');
  if (changed) {
    const guest = newEntityId();
    await f.store.addMembership({
      tenantId: f.scope.tenantId,
      sessionId: f.sessionId,
      principalId: guest,
      principalType: 'human',
      role: 'viewer',
      historyGrant: false,
      now: new Date()
    });
    await f.store.removeMembership(f.scope, f.sessionId, 'human', guest, new Date());
  }
  if (pending) {
    const before = await f.admission.listInputs(f.scope, f.sessionId, { limit: 10 });
    const due = (await f.store.getGoal(f.scope, f.sessionId, goal.id))!;
    await f.engine.wakeOne(f.scope, f.sessionId, due, new Date());
    const paused = await f.store.getGoal(f.scope, f.sessionId, goal.id);
    expect(paused).toMatchObject({
      status: 'paused',
      attention: { reason: 'calendar_watch_authority_changed' }
    });
    expect(paused?.authorization?.calendarDecision).toBeUndefined();
    expect(await f.admission.listInputs(f.scope, f.sessionId, { limit: 10 })).toEqual(before);
    return;
  }
  const call = {
    ...f.run.nativeCalls![0]!,
    providerOrTool: 'agenda.events.update',
    intent: {
      schemaDigest: 'test-schema',
      sideEffect: 'idempotent' as const,
      arguments: mode === 'different arguments' ? { ...cmd, eventId: peerId } : cmd
    },
    receipt: {
      outcome: 'succeeded' as const,
      result: {
        verification: { outcome: mode === 'not read back' ? 'unknown' : 'verified' },
        value: {
          event: {
            id: mode === 'different event' ? peerId : eventId,
            sourceId,
            startsAt: time.startsAt,
            endsAt: time.endsAt
          }
        }
      }
    }
  };
  const run = {
    ...f.run,
    nativeCalls:
      mode === 'missing receipt' || mode === 'authority changed before write' ? [] : [call]
  };
  await f.reconcile(run);
  const updated = (await f.store.getGoal(f.scope, f.sessionId, goal.id))!;
  expect(updated.status).toBe(mode === 'matching' ? 'active' : 'paused');
  expect(updated.authorization?.calendarDecision).toMatchObject(
    mode === 'matching' || mode === 'authority changed after write'
      ? { phase: 'applied', runId: run.runId, receiptCallId: call.callId }
      : { phase: 'unconfirmed', runId: run.runId }
  );
  if (mode !== 'matching')
    expect(updated.attention?.reason).toBe(
      changed ? 'calendar_watch_authority_changed' : 'calendar_change_unconfirmed'
    );
  await f.reconcile(run);
  expect(await f.store.getGoal(f.scope, f.sessionId, goal.id)).toEqual(updated);
});

it.each([false, true])(
  'rejects a shortened goal before finish and accepts correction (%s SQLite)',
  async (sqlite) => {
    const f = await fixture(sqlite);
    const validate = createGoalCompletionPreflight({ admission: f.admission, goals: f.store });
    const run = {
      id: f.run.runId,
      tenantId: f.scope.tenantId,
      input: { sessionContext: { sessionId: f.sessionId, answeringInputSeq: f.input.inputSeq } }
    } as import('@keeco/agent-runtime').RunRecord;
    await expect(validate(run, { ...f.report, objective: '实现' })).rejects.toThrow(
      `Expected objective: ${JSON.stringify(f.goal.objective)}`
    );
    await expect(validate(run, f.report)).resolves.toBeUndefined();
    expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.completion ?? null).toBeNull();
    for (const other of [
      { ...run, id: newEntityId() },
      { ...run, tenantId: newEntityId() },
      { ...run, runRole: 'child' as const },
      {
        ...run,
        input: {
          ...run.input,
          sessionContext: { ...run.input.sessionContext!, answeringInputSeq: 1 }
        }
      }
    ])
      await expect(validate(other, f.report)).rejects.toThrow('goal_completion_context_required');
    const canceled = new AbortController();
    canceled.abort();
    await expect(validate(run, f.report, canceled.signal)).rejects.toThrow();
    // The preflight does not mark the goal complete or replace reconciliation.
    await f.reconcile();
    await expect(validate(run, f.report)).rejects.toThrow('goal_completion_context_required');
  }
);

it.each([false, true])(
  'completes only from the goal run receipt and persists one completion (%s SQLite)',
  async (sqlite) => {
    const f = await fixture(sqlite);
    const quota = (await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.quota;
    await f.reconcile();
    await f.reconcile();
    const completed = (await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!;
    expect(completed).toMatchObject({
      status: 'complete',
      nextWake: null,
      quota,
      completion: {
        kind: 'agent_reported',
        runId: f.run.runId,
        inputId: f.input.id,
        finishCallId: 'tool:finish',
        report: f.report,
        evidence: f.evidence
      }
    });
    expect(
      (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events.filter(
        (event) => event.type === 'goal.updated'
      )
    ).toHaveLength(1);
    expect(await f.engine.wakeDue()).toEqual([]);
    if (f.db) {
      await f.db.close();
      const reopened = await SqliteDatabase.open(f.path);
      try {
        const store = await openSqliteSessionStore(reopened);
        expect(await store.getGoal(f.scope, f.sessionId, f.goal.id)).toEqual(completed);
      } finally {
        await reopened.close();
      }
    }
  }
);

it.each([
  'no_report',
  'wrong_objective',
  'wrong_digest',
  'missing_call',
  'failed_command',
  'failed_run',
  'child',
  'wrong_run',
  'human_input',
  'new_input',
  'paused',
  'stop_epoch'
])('does not turn %s into goal completion', async (condition) => {
  const f = await fixture();
  const run = structuredClone(f.run);
  const value = (
    run.nativeCalls![1]!.receipt!.result as {
      value: { goalCompletion?: { report: typeof f.report; evidence: typeof f.evidence } };
    }
  ).value;
  if (condition === 'no_report') delete value.goalCompletion;
  if (condition === 'wrong_objective') value.goalCompletion!.report.objective = '仅完成其中一步';
  if (condition === 'wrong_digest')
    value.goalCompletion!.evidence[0]!.resultDigest = 'sha256:forged';
  if (condition === 'missing_call')
    value.goalCompletion!.report.criteria[0]!.callIds = ['not-a-call'];
  if (condition === 'failed_command')
    (run.nativeCalls![0]!.receipt!.result as { value: { exitCode: number } }).value.exitCode = 1;
  if (condition === 'failed_run') Object.assign(run, { status: 'failed' });
  if (condition === 'child') Object.assign(run, { runRole: 'child' });
  if (condition === 'wrong_run') Object.assign(run, { runId: newEntityId() });
  if (condition === 'human_input')
    Object.assign(f.input, { actorType: 'human', actorId: f.actor.id });
  if (condition === 'human_input') vi.spyOn(f.admission, 'listInputs').mockResolvedValue([f.input]);
  if (condition === 'new_input') {
    const draft = await f.service.createDraft(f.scope.tenantId, f.actor);
    await f.service.submit(f.scope, f.actor, {
      sessionId: f.sessionId,
      submissionToken: draft.submissionToken,
      kind: 'context',
      text: '补充要求'
    });
  }
  if (condition === 'paused')
    await f.store.updateGoal(f.scope, f.sessionId, f.goal.id, {
      expectedRevision: 1,
      status: 'paused',
      now: new Date()
    });
  if (condition === 'stop_epoch') {
    const session = (await f.store.getSession(f.scope, f.sessionId))!;
    vi.spyOn(f.store, 'getSession').mockResolvedValue({
      ...session,
      stopEpoch: session.stopEpoch + 1
    });
  }
  await f.reconcile(run);
  expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).not.toBe('complete');
});

it.each(['alias', 'ambiguous_alias', 'failed_exact', 'foreign_run'])(
  'resolves legacy completion evidence with ledger identity rules: %s',
  async (condition) => {
    const f = await fixture();
    const run = structuredClone(f.run);
    const calls: CallRecord[] = run.nativeCalls!.map((call) => ({
      id: newEntityId(),
      runId: run.runId,
      taskId: newEntityId(),
      kind: 'tool',
      status: 'succeeded',
      capabilityId: call.providerOrTool,
      capabilityVersion: '1',
      input: { toolCallId: call.callId.replace('tool:', '') },
      idempotencyKey: call.callId,
      generation: 1,
      attemptCount: 1,
      sideEffect: 'none',
      deadlineAt: null,
      result: (call.receipt!.result as { value: Record<string, unknown> }).value,
      error: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }));
    const finish = calls[1]!.result as { goalCompletion: { evidence: typeof f.evidence } };
    finish.goalCompletion.evidence[0]!.callId = calls[0]!.id;
    if (condition === 'ambiguous_alias') calls.push({ ...calls[0]!, id: newEntityId() });
    if (condition === 'failed_exact') calls.push({ ...calls[0]!, id: 'check', status: 'failed' });
    if (condition === 'foreign_run') calls[0]!.runId = newEntityId();
    await f.reconcile({ ...run, executionKind: 'legacy', nativeCalls: [], calls });
    expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe(
      condition === 'alias' ? 'complete' : 'budget_exhausted'
    );
  }
);

it('does not bypass an unsuccessful native exact identity through the tool prefix', async () => {
  const f = await fixture();
  const calls = [
    ...f.run.nativeCalls!,
    {
      ...f.run.nativeCalls![0]!,
      callId: 'check',
      receipt: { outcome: 'failed' as const }
    }
  ];
  await f.reconcile({ ...f.run, nativeCalls: calls });
  expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe('budget_exhausted');
});

it.each(['pending', 'dispatched', 'waiting_question', 'awaiting_resolution', 'settled'] as const)(
  'does not complete while a descendant delegation remains %s',
  async (state) => {
    const f = await fixture();
    const childId = newEntityId();
    const base: SessionDelegationRecord = {
      id: newEntityId(),
      tenantId: f.scope.tenantId,
      sessionId: f.sessionId,
      parentRunId: f.run.runId,
      childRunId: childId,
      kind: 'task',
      taskPrompt: '核对结果',
      resultSchema: { type: 'object' },
      context: { taskPrompt: '核对结果', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      state: 'settled',
      result: {},
      resultDigest: null,
      resultValid: true,
      failure: null,
      createdByType: 'human',
      createdById: f.actor.id,
      authorityCeiling: {},
      createdAt: new Date(),
      updatedAt: new Date()
    };
    await reconcileSessionGoalCompletion({
      store: f.store,
      goals: f.store,
      admission: f.admission,
      scope: f.scope,
      sessionId: f.sessionId,
      run: f.run,
      now: new Date(),
      delegations: {
        listDelegations: async () => [
          {
            ...base,
            id: newEntityId(),
            parentRunId: childId,
            childRunId: newEntityId(),
            depth: 2,
            state
          },
          base
        ]
      }
    });
    expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe(
      state === 'settled' ? 'complete' : 'budget_exhausted'
    );
  }
);

it('retries atomic completion before settling the input after a database failure', async () => {
  const f = await fixture(true);
  const advance = new SessionAdvance({
    service: f.service,
    store: f.store,
    admission: f.admission,
    goals: f.store,
    runs: { getRun: async () => f.run }
  });
  await f.db!.query(
    "CREATE TRIGGER reject_completion BEFORE INSERT ON session_events WHEN NEW.type='goal.updated' BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END"
  );
  await expect(advance.advanceSession(f.scope, f.sessionId)).rejects.toThrow(
    'fixture interruption'
  );
  expect((await f.admission.getInput(f.scope, f.sessionId, f.input.id))!.status).toBe(
    'runtime_received'
  );
  expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe('budget_exhausted');
  await f.db!.query('DROP TRIGGER reject_completion');
  await advance.advanceSession(f.scope, f.sessionId);
  expect((await f.admission.getInput(f.scope, f.sessionId, f.input.id))!.status).toBe('processed');
  expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe('complete');
});

it('checks the session fence inside the SQLite completion transaction', async () => {
  const f = await fixture(true);
  const transact = f.db!.transact.bind(f.db);
  vi.spyOn(f.db!, 'transact').mockImplementationOnce(async (work) => {
    await f.db!.query('UPDATE sessions SET next_input_seq=next_input_seq+1 WHERE id=?', [
      f.sessionId
    ]);
    return transact(work);
  });
  await expect(f.reconcile()).rejects.toThrow();
  expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!.status).toBe('budget_exhausted');
  expect(
    (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events.some(
      (event) => event.type === 'goal.updated'
    )
  ).toBe(false);
});

it.each(['agent.plan', 'agent.result', 'tools.load', 'session.evidence.read'])(
  'does not use %s as independent completion evidence',
  async (tool) => {
    const f = await fixture();
    await expect(
      goalCompletionEvidence(f.report, async () => ({
        callId: 'check',
        tool,
        arguments: null,
        result: { content: '{}', encoding: 'stored-json' }
      }))
    ).rejects.toThrow('goal_completion_evidence_required');
  }
);

it.each([
  { status: 'completed', result: { exitCode: 1 }, passes: false },
  { status: 'completed', result: { exitCode: 0, timedOut: true }, passes: false },
  { status: 'completed', result: { exitCode: 0, canceled: true }, passes: false },
  { status: 'completed', result: { exitCode: null }, passes: false },
  { status: 'interrupted', result: { exitCode: 0 }, passes: false },
  { status: 'running', result: null, passes: false },
  { status: 'completed', result: { exitCode: 0 }, sourceCurrent: false, passes: false },
  { status: 'completed', result: { exitCode: 0 }, sourceCurrent: null, passes: false },
  {
    status: 'completed',
    result: { exitCode: 0, signal: null, timedOut: false, canceled: false },
    passes: true
  }
])(
  'checks the actual desktop command receipt before accepting completion (%j)',
  async ({ passes, ...value }) => {
    const f = await fixture();
    const checked = goalCompletionEvidence(f.report, async () => ({
      callId: 'check',
      tool: 'project.process.run',
      arguments: null,
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    }));
    if (passes) await expect(checked).resolves.toHaveLength(1);
    else await expect(checked).rejects.toThrow('goal_completion_evidence_failed');
  }
);

it.each([
  { conflicts: [{ path: 'src', reason: 'database_moved' }] },
  { rejected: [{ path: 'src', reason: 'quota' }] },
  { skippedOversized: ['large.dat'] },
  { skippedInvalid: ['link'] },
  { scanTruncated: true }
])(
  'rejects a successful command whose workspace did not fully synchronize (%j)',
  async (workspace) => {
    const f = await fixture();
    await expect(
      goalCompletionEvidence(f.report, async () => ({
        callId: 'check',
        tool: 'project.process.run',
        arguments: null,
        result: { content: JSON.stringify({ exitCode: 0, workspace }), encoding: 'stored-json' }
      }))
    ).rejects.toThrow('goal_completion_evidence_failed');
  }
);

it.each(['not a command result', 'null', '{}'])(
  'rejects an unstructured or incomplete command receipt (%s)',
  async (content) => {
    const f = await fixture();
    await expect(
      goalCompletionEvidence(f.report, async () => ({
        callId: 'check',
        tool: 'project.process.run',
        arguments: null,
        result: { content, encoding: 'stored-json' }
      }))
    ).rejects.toThrow('goal_completion_evidence_failed');
  }
);

it('takes a write that was not proven as an observation, never as proof', async () => {
  const f = await fixture();
  const read = async () => ({
    callId: 'check',
    tool: 'agenda.events.update',
    arguments: null,
    unproven: true as const,
    result: { content: '{"event":{}}', encoding: 'stored-json' as const }
  });
  await expect(goalCompletionEvidence(f.report, read)).rejects.toThrow(
    'goal_completion_evidence_failed'
  );
});

it('accepts a reproduced failure as observation while requiring a separate passing verification', async () => {
  const f = await fixture();
  const report = {
    ...f.report,
    criteria: [
      {
        requirement: '先运行测试确认原故障',
        purpose: 'observation' as const,
        callIds: ['baseline']
      },
      { requirement: '修复后通过测试', callIds: ['passing'] }
    ]
  };
  const read = async (callId: string) => ({
    callId,
    tool: 'project.process.run',
    arguments: null,
    result: {
      encoding: 'stored-json' as const,
      content: JSON.stringify({
        status: 'completed',
        sourceCurrent: callId === 'passing',
        result: { exitCode: callId === 'baseline' ? 1 : 0 }
      })
    }
  });
  await expect(goalCompletionEvidence(report, read)).resolves.toEqual([
    expect.objectContaining({ callId: 'baseline', purpose: 'observation' }),
    expect.objectContaining({ callId: 'passing' })
  ]);
  // An observation cannot waive verification when the same receipt is also
  // used for a claim of success, including across two separate criteria.
  report.criteria[1]!.callIds = ['baseline'];
  await expect(goalCompletionEvidence(report, read)).rejects.toThrow(
    'goal_completion_evidence_failed'
  );
});

it.each([
  { status: 'completed', result: { exitCode: 1 }, sourceCurrent: false, passes: true },
  { status: 'completed', result: { exitCode: 0 }, sourceCurrent: null, passes: true },
  { status: 'completed', result: { exitCode: null, timedOut: true }, passes: true },
  { status: 'completed', result: { exitCode: null, canceled: true }, passes: true },
  { status: 'completed', result: { exitCode: null, signal: 'SIGTERM' }, passes: true },
  { status: 'running', result: null, passes: false },
  { status: 'interrupted', result: null, passes: false },
  { status: 'completed', result: {}, passes: false },
  { status: 'completed', result: { exitCode: 'failed' }, passes: false }
])(
  'only accepts a finished, structured command result as an observation (%j)',
  async ({ passes, ...value }) => {
    const f = await fixture();
    const report = {
      ...f.report,
      criteria: [{ ...f.report.criteria[0]!, purpose: 'observation' as const }]
    };
    const checked = goalCompletionEvidence(report, async () => ({
      callId: 'check',
      tool: 'project.process.run',
      arguments: null,
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    }));
    if (passes) await expect(checked).resolves.toMatchObject([{ purpose: 'observation' }]);
    else await expect(checked).rejects.toThrow('goal_completion_evidence_failed');
  }
);

it.each(['agent.plan', 'agent.result', 'agent.finish', 'missing'])(
  'cannot use %s as an independent observation',
  async (tool) => {
    const f = await fixture();
    await expect(
      goalCompletionEvidence(
        {
          ...f.report,
          criteria: [
            {
              ...f.report.criteria[0]!,
              purpose: 'observation' as const
            }
          ]
        },
        async () =>
          tool === 'missing'
            ? null
            : {
                callId: 'check',
                tool,
                arguments: null,
                result: { content: '{}', encoding: 'stored-json' }
              }
      )
    ).rejects.toThrow('goal_completion_evidence_required');
  }
);

it.each(['valid', 'missing-purpose', 'changed-purpose', 'changed-receipt', 'failed-verification'])(
  'revalidates and persists observation purposes through SQLite settlement: %s',
  async (mode) => {
    const f = await fixture(true);
    const baseline = { status: 'completed', sourceCurrent: false, result: { exitCode: 1 } };
    f.report.criteria.unshift({
      requirement: '先复现故障',
      purpose: 'observation',
      callIds: ['baseline']
    });
    f.evidence.unshift({
      callId: 'tool:baseline',
      tool: 'project.process.run',
      purpose: 'observation',
      resultDigest: historyContentDigest(JSON.stringify(baseline))
    });
    const run: RunFacts = {
      ...f.run,
      nativeCalls: [
        {
          ...f.run.nativeCalls![0]!,
          callId: 'tool:baseline',
          receipt: { outcome: 'succeeded', result: { value: baseline } }
        },
        ...f.run.nativeCalls!
      ]
    };
    if (mode === 'missing-purpose') delete f.evidence[0]!.purpose;
    if (mode === 'changed-purpose') f.report.criteria[0]!.purpose = 'verification';
    if (mode === 'changed-receipt') baseline.result.exitCode = 2;
    if (mode === 'failed-verification')
      (run.nativeCalls![1]!.receipt!.result as { value: { exitCode: number } }).value.exitCode = 1;
    await f.reconcile(run);
    const goal = (await f.store.getGoal(f.scope, f.sessionId, f.goal.id))!;
    expect(goal.status).toBe(mode === 'valid' ? 'complete' : 'budget_exhausted');
    await f.db!.close();
    const reopened = await SqliteDatabase.open(f.path);
    try {
      const store = await openSqliteSessionStore(reopened);
      expect(await store.getGoal(f.scope, f.sessionId, f.goal.id)).toEqual(goal);
      if (mode === 'valid')
        expect(goal.completion).toMatchObject({
          report: {
            criteria: [
              expect.objectContaining({ purpose: 'observation' }),
              expect.objectContaining({ callIds: ['check'] })
            ]
          },
          evidence: [
            expect.objectContaining({ purpose: 'observation' }),
            expect.objectContaining({ callId: 'tool:check' })
          ]
        });
    } finally {
      await reopened.close();
    }
  }
);

it.each(['missing', 'partial', 'stale', 'observation', 'complete'])(
  'checks both selected versions at preflight and settlement (%s)',
  async (mode) => {
    const a = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'a'.repeat(64) };
    const b = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'b'.repeat(64) };
    const f = await fixture(mode === 'complete', {
      objective: '逐页比对两份 PDF',
      execution: { connectors: [], attachmentVersionIds: [a.attachmentId, b.attachmentId] }
    });
    const context: import('@keeco/agent-runtime').RunSessionContext = {
      sessionId: f.sessionId,
      policyRevision: 1,
      digest: 'snapshot',
      sourceInputSeq: f.input.inputSeq,
      answeringInputSeq: f.input.inputSeq,
      goalContinuation: { goalId: f.goal.id, wake: 1 },
      sections: [a, b].map(({ attachmentId, contentDigest }) => ({
        role: 'input',
        inputId: f.input.id,
        text: '',
        contentParts: [
          {
            type: 'file',
            source: {
              kind: 'attachment',
              attachmentId,
              digest: contentDigest,
              mediaType: 'application/pdf'
            }
          }
        ]
      }))
    };
    const validate = createGoalCompletionPreflight({ admission: f.admission, goals: f.store });
    f.report.criteria = [];
    f.evidence.length = 0;
    const calls = [a, b].slice(0, mode === 'missing' ? 1 : 2).map((item, index) => {
      const wholeAttachment =
        index && mode === 'stale' ? { ...b, contentDigest: a.contentDigest } : item;
      const value = {
        ...wholeAttachment,
        coverage: index && mode === 'partial' ? 'partial' : 'complete',
        pageCount: 2,
        pages: index && mode === 'partial' ? [{ page: 1 }] : [{ page: 1 }, { page: 2 }]
      };
      const callId = 'tool:read' + index;
      const tool = 'session.attachment.read';
      const purpose = mode === 'observation' ? { purpose: 'observation' as const } : {};
      f.report.criteria.push({
        requirement: '逐页核对',
        callIds: [callId],
        ...purpose,
        ...(index && mode === 'partial' ? {} : { wholeAttachment })
      });
      f.evidence.push({
        callId,
        tool,
        resultDigest: historyContentDigest(JSON.stringify(value)),
        ...purpose
      });
      return {
        ...f.run.nativeCalls![0]!,
        callId,
        providerOrTool: tool,
        receipt: { outcome: 'succeeded' as const, result: { value } }
      };
    });
    const check = validate(
      {
        id: f.run.runId,
        tenantId: f.scope.tenantId,
        input: { sessionContext: context }
      } as import('@keeco/agent-runtime').RunRecord,
      f.report
    );
    if (mode === 'complete') await expect(check).resolves.toMatchObject({ attachments: [a, b] });
    else await expect(check).rejects.toThrow('goal_attachment_coverage_incomplete');
    await f.reconcile({
      ...f.run,
      ...goalAttachmentFacts(context),
      nativeCalls: [...calls, f.run.nativeCalls![1]!]
    });
    expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))?.status === 'complete').toBe(
      mode === 'complete'
    );
  }
);

it.each([
  ['Read the entire A.pdf and page 3 of B.pdf.', [3]],
  ['Compare the entire A.pdf with page 3 of B.pdf.', [3]],
  ['Compare every page of A.pdf with page 3 of B.pdf.', [3], 'all'],
  ['Review every page of A.pdf. B.pdf is just context.', undefined, 'all'],
  ['通读 A 和 B 的第 2 至 4 页', [2, 3, 4]],
  ['Read the entire document A and the first 2 pages of B.', [1, 2]],
  ['Read A.pdf in full. B.pdf is for reference only.', undefined],
  ['阅读 A 全文并给出 B 的摘要。', undefined],
  ['Read A.pdf in full and summarize B.pdf.', undefined]
] as const)(
  'binds each named input to its own range, independent of review (%s)',
  async (objective, pages, firstPages?: 'all') => {
    const a = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'a'.repeat(64) };
    const b = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'b'.repeat(64) };
    const f = await fixture(false, {
      objective,
      acceptance: { semanticReview: true },
      execution: { connectors: [], attachmentVersionIds: [b.attachmentId, a.attachmentId] }
    });
    const { goalAttachmentVersions } = goalAttachmentFacts({
      sessionId: f.sessionId,
      policyRevision: 1,
      sourceInputSeq: 1,
      digest: 'snapshot',
      goalContinuation: { goalId: f.goal.id, wake: 1 },
      sections: [
        {
          role: 'input',
          inputId: f.input.id,
          text: '',
          contentParts: [
            {
              type: 'file',
              name: 'A.pdf',
              source: {
                kind: 'attachment',
                attachmentId: a.attachmentId,
                digest: a.contentDigest,
                mediaType: 'application/pdf'
              }
            },
            {
              type: 'text',
              text: '',
              source: {
                kind: 'attachment',
                name: 'B.pdf',
                attachmentId: b.attachmentId,
                digest: b.contentDigest,
                mediaType: 'application/pdf'
              }
            }
          ]
        }
      ]
    });
    const check = () => goalCompletionScope(f.goal, f.report, goalAttachmentVersions);
    expect(check).toThrow('goal_attachment_coverage_incomplete');
    f.report.criteria[0]!.wholeAttachment = a;
    const first = firstPages ? { ...a, pages: firstPages } : a;
    expect(check()).toEqual({
      purpose: 'verification',
      semanticReview: true,
      attachments: pages ? [first, { ...b, pages }] : [first]
    });
  }
);

it('distinguishes explicitly reference-only files from an omitted scope on both stored and older goals', async () => {
  const a = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'a'.repeat(64) };
  const b = { attachmentId: newEntityId(), contentDigest: 'sha256:' + 'b'.repeat(64) };
  const f = await fixture(false, {
    objective: 'Compare all pages, do not send the result.',
    acceptance: { semanticReview: true },
    execution: { connectors: [], attachmentVersionIds: [a.attachmentId, b.attachmentId] }
  });
  const check = () => goalCompletionScope(f.goal, f.report, [a, b]);
  expect(check).toThrow('goal_attachment_coverage_incomplete');
  delete f.goal.authorization!.acceptance;
  expect(check).toThrow('goal_attachment_coverage_incomplete');
  f.goal.authorization!.acceptance = { attachments: [], semanticReview: true };
  expect(check()).toEqual({ purpose: 'verification', attachments: [], semanticReview: true });
});

it('enforces the selected pages and leaves reference files outside the required scope', async () => {
  const attachmentId = newEntityId(),
    other = newEntityId();
  const contentDigest = 'sha256:' + 'c'.repeat(64);
  const acceptance = {
    purpose: 'verification' as const,
    attachments: [{ attachmentId, contentDigest, pages: [2] }]
  };
  const execution = { connectors: [], attachmentVersionIds: [attachmentId, other] };
  const f = await fixture(false, {
    objective: 'Review page 2. The second file is for reference only.',
    acceptance,
    execution
  });
  const validate = createGoalCompletionPreflight({ admission: f.admission, goals: f.store });
  const scope = await validate(
    {
      id: f.run.runId,
      tenantId: f.scope.tenantId,
      input: { sessionContext: { sessionId: f.sessionId, answeringInputSeq: f.input.inputSeq } }
    } as import('@keeco/agent-runtime').RunRecord,
    f.report
  );
  const check = (page: number, id = attachmentId, digest = contentDigest) =>
    goalCompletionEvidence(
      f.report,
      async (callId) => ({
        callId,
        tool: 'session.attachment.read',
        arguments: null,
        result: {
          encoding: 'stored-json',
          content: JSON.stringify({
            attachmentId: id,
            contentDigest: digest,
            pageCount: 2,
            pages: [{ page }]
          })
        }
      }),
      undefined,
      undefined,
      scope
    );
  await expect(check(1)).rejects.toThrow('missing pages 2');
  await expect(check(2, other)).rejects.toThrow('goal_attachment_coverage_incomplete');
  await expect(check(2, attachmentId, 'sha256:' + 'd'.repeat(64))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  await expect(check(2)).resolves.toHaveLength(1);
  await expect(
    f.engine.createGoal(f.scope, f.sessionId, {
      actor: f.actor,
      goalId: newEntityId(),
      objective: 'Read',
      now: new Date(),
      stopEpoch: 0,
      execution: { connectors: [], attachmentVersionIds: [other] },
      acceptance
    })
  ).rejects.toMatchObject({ code: 'goal_authorization_required' });
});

it.each([true, false])(
  'settles observations alone only for observational goals (%s)',
  async (observe) => {
    const f = await fixture(false, {
      objective: observe ? 'Only record the previous failure' : 'Verify the repair'
    });
    f.report.criteria[0]!.purpose = 'observation';
    f.evidence[0]!.purpose = 'observation';
    await f.reconcile();
    expect((await f.store.getGoal(f.scope, f.sessionId, f.goal.id))?.status === 'complete').toBe(
      observe
    );
  }
);

it('combines long page sets across criteria without concealing gaps, mixed purposes or inconsistent counts', async () => {
  const wholeAttachment = {
    attachmentId: newEntityId(),
    contentDigest: 'sha256:' + 'a'.repeat(64)
  };
  const ids = Array.from({ length: 21 }, (_, i) => String(i));
  const report = sessionGoalCompletionReportSchema.parse({
    objective: 'Read every page',
    summary: 'Read',
    criteria: [ids.slice(0, 20), ids.slice(20)].map((callIds) => ({
      requirement: 'Review pages',
      wholeAttachment,
      callIds
    }))
  });
  const check = (last = 81, count = 81) =>
    goalCompletionEvidence(report, async (callId) => ({
      callId,
      tool: 'session.attachment.read',
      arguments: null,
      result: {
        encoding: 'stored-json',
        content: JSON.stringify({
          ...wholeAttachment,
          pageCount: callId === '20' ? count : 81,
          pages:
            callId === '20'
              ? [{ page: last }]
              : Array.from({ length: 4 }, (_, i) => ({ page: 4 * Number(callId) + i + 1 }))
        })
      }
    }));
  await expect(check()).resolves.toHaveLength(21);
  await expect(check(80)).rejects.toThrow('missing pages 81');
  await expect(check(81, 82)).rejects.toThrow('goal_attachment_page_count_changed');
  report.criteria[1]!.purpose = 'observation';
  await expect(check()).rejects.toThrow('goal_attachment_coverage_incomplete');
});

it('requires cited reads of the same attachment version to cover every page of a whole-file claim', async () => {
  const contentDigest = 'sha256:' + 'f'.repeat(64);
  const wholeAttachment = { attachmentId: newEntityId(), contentDigest };
  const report = {
    objective: 'Review PDF',
    summary: 'Reviewed',
    criteria: [{ requirement: 'Review every page', wholeAttachment, callIds: ['first', 'last'] }]
  };
  const evidence =
    (secondPage: number, secondDigest = contentDigest) =>
    async (callId: string) => ({
      callId,
      tool: 'session.attachment.read',
      arguments: null,
      result: {
        encoding: 'stored-json' as const,
        content: JSON.stringify({
          ...wholeAttachment,
          contentDigest: callId === 'first' ? contentDigest : secondDigest,
          coverage: 'partial',
          pageCount: 2,
          pages: [{ page: callId === 'first' ? 1 : secondPage }]
        })
      }
    });
  await expect(goalCompletionEvidence(report, evidence(1))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  await expect(goalCompletionEvidence(report, evidence(2, 'old'))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  await expect(goalCompletionEvidence(report, evidence(2))).resolves.toHaveLength(2);
  const renamedReader = async (callId: string) => ({
    ...(await evidence(2)(callId)),
    tool: 'example.read_material'
  });
  await expect(goalCompletionEvidence(report, renamedReader)).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  await expect(
    goalCompletionEvidence(report, renamedReader, undefined, (tool) =>
      tool === 'example.read_material' ? 'attachmentReader' : undefined
    )
  ).resolves.toHaveLength(2);
  const structured =
    (textExtraction: string, textTruncated = false) =>
    async (id: string) => {
      const receipt = await evidence(2)(id);
      if (id !== 'last') return receipt;
      return {
        ...receipt,
        result: {
          ...receipt.result,
          content: JSON.stringify({
            ...wholeAttachment,
            format: 'pdf',
            coverage: 'partial',
            text: 'page two',
            target: { page: 2 },
            structure: { pageCount: 2, textExtraction, textTruncated }
          })
        }
      };
    };
  await expect(goalCompletionEvidence(report, structured('pdfjsPage'))).resolves.toHaveLength(2);
  for (const incomplete of [
    structured('pdfjsCharactersV1'),
    structured('pdfjsRegion'),
    structured('pdfjsPage', true)
  ])
    await expect(goalCompletionEvidence(report, incomplete)).rejects.toThrow(
      'goal_attachment_coverage_incomplete'
    );
});

it('requires contiguous ranges of one complete text source for whole attachment coverage', async () => {
  const wholeAttachment = {
    attachmentId: newEntityId(),
    contentDigest: 'sha256:' + 'a'.repeat(64)
  };
  const report = {
    objective: 'Read document',
    summary: 'Reviewed',
    criteria: [{ requirement: 'Read every paragraph', wholeAttachment, callIds: ['last', 'first'] }]
  };
  const read =
    (offset: number, sourceCoverage = 'complete', verifiedPreviewEnd?: number) =>
    async (callId: string) => ({
      callId,
      tool: 'session.attachment.read',
      arguments: null,
      result: {
        encoding: 'stored-json' as const,
        content: JSON.stringify({
          ...wholeAttachment,
          format: 'docx',
          sourceCoverage,
          verifiedPreviewEnd,
          coverage: 'partial',
          totalCharacters: 4,
          offset: callId === 'last' ? offset : 0,
          text: callId === 'last' ? 'abcd'.slice(offset) : 'ab'
        })
      }
    });
  await expect(goalCompletionEvidence(report, read(2))).resolves.toHaveLength(2);
  await expect(goalCompletionEvidence(report, read(3))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  await expect(goalCompletionEvidence(report, read(2, 'partial'))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  report.criteria[0]!.callIds = ['last'];
  await expect(goalCompletionEvidence(report, read(2, 'complete', 2))).resolves.toHaveLength(1);
  await expect(goalCompletionEvidence(report, read(3, 'complete', 2))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
});

it('joins only long, consecutive text reads for the same attachment version and purpose across criteria', async () => {
  const wholeAttachment = {
    attachmentId: newEntityId(),
    contentDigest: 'sha256:' + 'a'.repeat(64)
  };
  const ids = Array.from({ length: 21 }, (_, index) => String(index));
  const report = sessionGoalCompletionReportSchema.parse({
    objective: 'Read the entire document',
    summary: 'Reviewed',
    criteria: [
      { requirement: 'First part', wholeAttachment, callIds: ids.slice(0, 20) },
      { requirement: 'Last part', wholeAttachment, callIds: ids.slice(20) }
    ]
  });
  const read =
    (size = 24000) =>
    async (callId: string) => ({
      callId,
      tool: 'session.attachment.read',
      arguments: null,
      result: {
        encoding: 'stored-json' as const,
        content: JSON.stringify({
          ...wholeAttachment,
          format: 'docx',
          sourceCoverage: 'complete',
          coverage: 'partial',
          totalCharacters: ids.length * size,
          offset: Number(callId) * size,
          text: 'a'.repeat(size)
        })
      }
    });
  await expect(goalCompletionEvidence(report, read())).resolves.toHaveLength(21);
  await expect(goalCompletionEvidence(report, read(1))).rejects.toThrow(
    'goal_attachment_coverage_incomplete'
  );
  for (const change of [
    { purpose: 'observation' as const },
    { wholeAttachment: { ...wholeAttachment, attachmentId: newEntityId() } },
    { wholeAttachment: { ...wholeAttachment, contentDigest: 'sha256:' + 'b'.repeat(64) } },
    { callIds: ['19', '20'] },
    { callIds: ['19'] }
  ]) {
    const changed = {
      ...report,
      criteria: [report.criteria[0]!, { ...report.criteria[1]!, ...change }]
    };
    await expect(goalCompletionEvidence(changed, read())).rejects.toThrow(
      'goal_attachment_coverage_incomplete'
    );
  }
});
