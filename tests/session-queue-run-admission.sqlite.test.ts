import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  type AcceptSubmissionInput,
  type SessionAdmissionRunPort,
  type SessionInputRecord,
  openSqliteSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { buildExecutionBinding, type SubmitRunInput } from '@keeco/agent-runtime';
import { dispatchedEarlierSql } from '../packages/agent-runtime/src/store/queue-position.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { PgMirroringSessionLedgerQueries } from '../packages/agent-runtime/src/store/session-ledger.js';
import {
  queueRunAdmissionCases,
  type QueueRunAdmissionBackend,
  type QueuedMessage
} from './helpers/session-queue-run-admission.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import {
  localAdmissionRunPort,
  localSessionAdmission,
  localSessionDelegations
} from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import type { LocalSessionAdmission, SqlSessionDelegationStore } from '@keeco/session';

const T0 = new Date();
const after = (ms: number) => new Date(T0.getTime() + ms);
const BUDGET = {
  maxCalls: 10,
  maxAttemptsPerCall: 3,
  runDeadlineMs: 3_600_000
} satisfies RunBudget;
const scope = { tenantId: 'tenant-a' };

let directory: string;
let database: SqliteDatabase;
let sessions: SqlSessionStore;
let admission: LocalSessionAdmission;
let delegations: SqlSessionDelegationStore;
let runs: SqliteRunStore;
let tokens = 0;

const port = (): SessionAdmissionRunPort => ({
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
});

const textOf = (input: SessionInputRecord) => String((input.content as { text: string }).text);

const backend = {
  async queue(sessionId?: string) {
    const credential = await admission.createDraft('tenant-a', 'user-1', 60_000, T0);
    const accepted = await admission.accept({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      actor: { type: 'human', id: 'user-1' },
      submissionToken: credential.submissionToken,
      payloadDigest: `digest-${++tokens}`,
      kind: 'queue',
      content: { text: `message ${tokens}` },
      now: after(tokens * 10),
      ...(sessionId ? { sessionId } : {})
    } satisfies AcceptSubmissionInput);
    if (accepted.outcome !== 'accepted') throw new Error(accepted.outcome);
    return { sessionId: accepted.sessionId, inputId: accepted.inputId };
  },
  async control(sessionId, body) {
    const receipt = await admission.applyControl({
      controlToken: newEntityId(),
      sessionId,
      tenantId: 'tenant-a',
      actorType: 'human',
      actorId: 'user-1',
      action: body.action,
      expectedControlRevision: (await sessions.getSession(scope, sessionId))!.controlRevision,
      scope: 'session',
      inputId: body.inputId ?? null,
      ...(body.beforeInputId === undefined ? {} : { beforeInputId: body.beforeInputId }),
      now: after(1000)
    });
    if (
      !['promoted', 'reordered', 'stopped', 'stopping', 'target_settled'].includes(receipt.outcome)
    )
      throw new Error(receipt.outcome);
  },
  async claimNext(sessionId, at) {
    const claimed = await admission.claimNextQueued(
      scope,
      sessionId,
      `run-${at}`,
      `resume:${at}`,
      after(at)
    );
    return claimed?.input ?? null;
  },
  async submit(queued, now = after(60_000)) {
    const input = (await admission.getInput(scope, queued.sessionId, queued.inputId))!;
    const current = (await sessions.getSession(scope, input.sessionId))!;
    return runs.submitRun({
      runId: newEntityId(),
      taskId: newEntityId(),
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: `session-input:${input.id}`,
      idempotencyDigest: `digest-run-${input.id}`,
      prompt: textOf(input),
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: {
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        subject: { kind: 'user', id: 'user-1' },
        source: 'trusted-local',
        delegatedBy: null
      },
      history: null,
      now,
      sessionAdmission: {
        sessionId: input.sessionId,
        inputId: input.id,
        stopEpoch: current.stopEpoch,
        role: current.mainRunId ? 'continuation' : 'root'
      },
      sessionContext: {
        sessionId: input.sessionId,
        sourceInputSeq: input.inputSeq,
        answeringInputSeq: input.inputSeq,
        policyRevision: current.policyRevision,
        digest: `history-${input.id}`,
        sections: [{ role: 'input', inputId: input.id, text: textOf(input) }]
      }
    } satisfies SubmitRunInput);
  },
  async settle(outcome) {
    if (outcome.outcome !== 'created') return;
    await database.query("UPDATE agent_runs SET status='succeeded' WHERE id=?", [outcome.run.id]);
  },
  input: (queued: QueuedMessage) => admission.getInput(scope, queued.sessionId, queued.inputId),
  async isHeld(sessionId) {
    return Boolean((await sessions.getSession(scope, sessionId))?.dispatchPaused);
  },
  revalidate: (runId) => runs.revalidateSessionRun(runId),
  async place(positions, requeue = false) {
    for (const [inputId, queuePosition] of positions)
      await database.query(
        requeue
          ? "UPDATE session_inputs SET queue_position=?,status='queued',claim=NULL WHERE id=?"
          : 'UPDATE session_inputs SET queue_position=? WHERE id=?',
        [queuePosition, inputId]
      );
  },
  retire(inputId) {
    return database
      .query("UPDATE session_inputs SET status='processed',claim=NULL WHERE id=?", [inputId])
      .then(() => undefined);
  },
  async queuedAheadOf(inputId) {
    const rows = await database.query(
      `SELECT older.id FROM session_inputs older JOIN session_inputs current ON current.id=?
        WHERE older.session_id=current.session_id AND older.tenant_id=current.tenant_id
          AND older.kind IN ('advance','queue') AND older.status='queued' AND older.id<>current.id
          AND ${dispatchedEarlierSql('older', 'current')}`,
      [inputId]
    );
    return rows.rows.map((row) => String(row['id']));
  },
  async submitChild(parent) {
    const current = (await sessions.getSession(scope, parent.sessionId))!;
    return submitChildRun(parent, current);
  },
  release: (sessionId, inputId, at) =>
    admission.releaseQueuedInput!(scope, sessionId, inputId, after(at))
} satisfies QueueRunAdmissionBackend;

/** One delegation and its child Run, as SessionDelegation.submitChild records them. */
async function submitChildRun(
  parent: { runId: string; sessionId: string },
  current: { stopEpoch: number; policyRevision: number },
  retainBinding = false
) {
  const delegationId = newEntityId();
  const created = await delegations.createDelegation(scope, parent.sessionId, {
    delegationId,
    parentRunId: parent.runId,
    kind: 'task',
    taskPrompt: 'child task',
    resultSchema: { type: 'string' },
    context: { taskPrompt: 'child task', inputs: {}, participation: 'parent-run' },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-1',
    authorityCeiling: null,
    now: after(60_000)
  });
  if (created.outcome !== 'created') throw new Error(created.outcome);
  let submission: SubmitRunInput = {
    runId: newEntityId(),
    taskId: newEntityId(),
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    authority: 'local',
    idempotencyKey: `delegation:${delegationId}`,
    idempotencyDigest: `digest-${delegationId}`,
    prompt: 'child task',
    tools: [],
    budget: BUDGET,
    binding: null,
    principal: {
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      subject: { kind: 'user', id: 'user-1' },
      source: 'trusted-local',
      delegatedBy: null
    },
    history: null,
    now: after(60_000),
    sessionAdmission: {
      sessionId: parent.sessionId,
      inputId: delegationId,
      stopEpoch: current.stopEpoch,
      role: 'child',
      parentRunId: parent.runId
    },
    sessionContext: {
      sessionId: parent.sessionId,
      sourceInputSeq: 1,
      policyRevision: current.policyRevision,
      parentRunId: parent.runId,
      digest: `history-${delegationId}`,
      sections: []
    }
  };
  if (retainBinding) {
    const parentRun = (await runs.getRun(parent.runId))!;
    if (!parentRun.binding) throw new Error('parent binding missing');
    const reservation = await runs.reserveChildBudget(
      scope.tenantId,
      parent.runId,
      delegationId,
      BUDGET,
      new Date()
    );
    if (!reservation) throw new Error('child budget unavailable');
    if (reservation.deadlineAt === null) throw new Error('child budget deadline missing');
    const binding = buildExecutionBinding({ ...parentRun.binding, budget: reservation.budget });
    const context = {
      ...submission.sessionContext!,
      budgetDeadlineAt: reservation.deadlineAt
    };
    const bindingSource = await runs.findAcceptedChildBinding(
      { tenantId: scope.tenantId, workspaceId: 'ws-1' },
      binding,
      submission.sessionAdmission!,
      context
    );
    if (!bindingSource) throw new Error('child binding unavailable');
    submission = {
      ...submission,
      binding,
      bindingSource,
      budget: reservation.budget,
      sessionContext: context
    };
  }
  const outcome = await runs.submitRun(submission);
  if (outcome.outcome === 'created')
    await delegations.attachChildRun(
      scope,
      parent.sessionId,
      delegationId,
      outcome.run.id,
      after(60_000)
    );
  return outcome;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-queue-run-admission-'));
  database = await SqliteDatabase.open(join(directory, 'owner.db'));
  sessions = await openSqliteSessionStore(database);
  delegations = localSessionDelegations(database);
  await applySessionDelegationSchema(database);
  admission = localSessionAdmission(database, port());
  runs = await SqliteRunStore.open(database, {
    sessions: new PgMirroringSessionLedgerQueries(database)
  });
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

queueRunAdmissionCases(describe, () => backend);

it('gives a queued advance the claim time and run identity of its own admission', async () => {
  admission = localSessionAdmission(database, localAdmissionRunPort(database));
  const { sessionId, inputId: firstInputId } = await backend.queue();
  await backend.claimNext(sessionId, 3000);
  const predecessor = await backend.submit({ sessionId, inputId: firstInputId });
  if (predecessor.outcome !== 'created') throw new Error(predecessor.outcome);

  const createdAt = after(61_000);
  const credential = await admission.createDraft('tenant-a', 'user-1', 60_000, createdAt);
  const received = await admission.accept({
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    actor: { type: 'human', id: 'user-1' },
    submissionToken: credential.submissionToken,
    payloadDigest: 'queued-advance',
    kind: 'advance',
    content: { text: 'Follow-up' },
    now: createdAt,
    sessionId
  });
  if (received.outcome !== 'accepted') throw new Error(received.outcome);
  expect(received.disposition).toBe('queued');
  await backend.settle(predecessor);

  const reservationAt = after(360_000);
  const reservation = await admission.claimNextQueued(
    scope,
    sessionId,
    predecessor.run.id,
    `resume:${reservationAt.toISOString()}`,
    reservationAt
  );
  expect(reservation?.input).toMatchObject({ id: received.inputId, status: 'attached' });
  expect(reservation?.claim.claimedByRun).toBe(predecessor.run.id);

  const queued = { sessionId, inputId: received.inputId };
  const claimedAt = after(361_000);
  const run = await backend.submit(queued, claimedAt);
  if (run.outcome !== 'created') throw new Error(run.outcome);
  expect(await backend.input(queued)).toMatchObject({
    kind: 'advance',
    status: 'runtime_received',
    createdAt,
    claim: {
      claimedByRun: run.run.id,
      requestRef: `session-input:${received.inputId}`,
      claimedAt: claimedAt.toISOString()
    }
  });
});

async function releasedParent() {
  const queued = await backend.queue();
  await backend.control(queued.sessionId, { action: 'stop' });
  await backend.control(queued.sessionId, { action: 'send_queued', inputId: queued.inputId });
  await backend.claimNext(queued.sessionId, 3000);
  const submitted = await backend.submit(queued);
  if (submitted.outcome !== 'created') throw new Error(submitted.outcome);
  return { runId: submitted.run.id, sessionId: queued.sessionId };
}

it('dispatches a released task and its descendants through the native ledger until another stop', async () => {
  const parent = await releasedParent();
  const child = await backend.submitChild(parent);
  if (child.outcome !== 'created') throw new Error(child.outcome);
  const grandchild = await backend.submitChild({ ...parent, runId: child.run.id });
  if (grandchild.outcome !== 'created') throw new Error(grandchild.outcome);
  const ledger = localRunLedger(database, { now: () => after(60_000) });
  const dispatches = [];
  for (const runId of [parent.runId, child.run.id, grandchild.run.id]) {
    const mapping = {
      runId,
      tenantId: scope.tenantId,
      conversationId: parent.sessionId,
      runtimeSessionId: newEntityId(),
      publicationId: 'test',
      generationId: 'test',
      createdAt: after(60_000).toISOString()
    };
    const claimed = await ledger.claimQueuedRun(mapping);
    if (!claimed.claimed) throw new Error(claimed.reason);
    const dispatch = {
      ownership: { ...mapping, writerFence: claimed.fence },
      callId: 'tool:before-stop',
      attemptId: newEntityId(),
      providerOrTool: 'files.read',
      kind: 'tool' as const
    };
    expect(await ledger.beginDispatch(dispatch)).toMatchObject({ state: 'new' });
    dispatches.push(dispatch);
  }
  expect(await backend.isHeld(parent.sessionId)).toBe(true);
  await backend.control(parent.sessionId, { action: 'stop' });
  for (const dispatch of dispatches)
    expect(
      await ledger.beginDispatch({
        ...dispatch,
        callId: 'tool:after-stop',
        attemptId: newEntityId()
      })
    ).toMatchObject({ state: 'refused', reason: 'session_authorization_revoked' });
});

it('commits the retained child binding under a held queue and keeps the stop fence', async () => {
  const parent = await releasedParent();
  const run = (await runs.getRun(parent.runId))!;
  const binding = buildExecutionBinding({
    principal: run.input.principal!,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget: BUDGET,
    compilerVersion: 'test',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });
  await database.query('UPDATE agent_runs SET binding=? WHERE id=?', [
    JSON.stringify(binding),
    parent.runId
  ]);
  const current = (await sessions.getSession(scope, parent.sessionId))!;
  const child = await submitChildRun(parent, current, true);
  expect(child.outcome).toBe('created');
  await backend.control(parent.sessionId, { action: 'stop' });
  await expect(submitChildRun(parent, current, true)).rejects.toThrow();
});

it('projects delivery identity and routing without the admitted tool closure', async () => {
  const { sessionId, inputId } = await backend.queue();
  const delivery = {
    questionResponseMode: 'respond',
    continuationRunId: newEntityId(),
    trigger: 'companion-greeting',
    modelRoute: { source: 'automatic' }
  };
  const full = { ...delivery, executionBinding: { instructions: 'x'.repeat(128000) } };
  await database.query('UPDATE session_inputs SET authority_ceiling=? WHERE id=?', [
    JSON.stringify(full),
    inputId
  ]);
  let bytes = 0;
  const stop = database.observeOperations((event) => {
    bytes += event.readBytes;
  });
  const row = await admission.getDeliveryInput(scope, sessionId, inputId);
  stop();
  expect(row?.authorityCeiling).toEqual(delivery);
  expect(bytes).toBeLessThan(10000);
  expect((await admission.getInput(scope, sessionId, inputId))?.authorityCeiling).toEqual(full);
  expect(await admission.getDeliveryInput({ tenantId: 'other' }, sessionId, inputId)).toBeNull();
});
