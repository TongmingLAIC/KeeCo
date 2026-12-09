/** Goal mutations racing a successful preflight must win before input admission. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation,
  type AcceptSubmissionInput,
  type SessionAdmissionRunPort,
  openSqliteSessionStore
} from '@keeco/session';
import { localSessionAdmission } from './helpers/local-stores.js';
import type { LocalSessionAdmission } from '@keeco/session';

const scope = { tenantId: 'goal-fence-test', workspaceId: 'workspace' };
const actor = { type: 'human' as const, id: 'owner' };
const base = Date.parse('2026-10-21T00:00:00Z');
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const idleRuns: SessionAdmissionRunPort = {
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

async function fixture(kind: 'memory' | 'sqlite', maxElapsedMs = 60_000) {
  const core = createMemorySessionCore();
  let database: SqliteDatabase | undefined;
  if (kind === 'sqlite') {
    const root = await mkdtemp(join(tmpdir(), 'keeco-goal-fence-'));
    database = await SqliteDatabase.open(join(root, 'test.db'));
    const owner = database;
    cleanup.push(async () => {
      await owner.close();
      await rm(root, { recursive: true, force: true });
    });
  }
  const store = database ? await openSqliteSessionStore(database) : new InMemorySessionStore(core);
  if (database) await SqliteRunStore.open(database);
  const admission = database
    ? localSessionAdmission(database, idleRuns)
    : new InMemorySessionAdmission(core);
  let clock = base;
  const now = () => new Date(clock);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const preflightEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const submitRun = vi.fn(async (input: { sessionId: string }) => {
    const runId = newEntityId();
    if (database) await insertLedgerRun(database, input.sessionId, runId);
    return { outcome: 'created' as const, runId };
  });
  const service = new SessionService({
    store,
    admission,
    now,
    execution: {
      preflight: async () => {
        entered();
        await gate;
        return { ok: true };
      },
      submitRun,
      cancelRun: async () => true
    }
  });
  const engine = new SessionGoalContinuation({ store, goals: store, sessions: service, now });
  const sessionId = newEntityId();
  await store.createSession({
    ...scope,
    sessionId,
    ownerType: 'human',
    ownerId: actor.id,
    title: 'Goal',
    now: now()
  });
  await store.addMembership({
    ...scope,
    sessionId,
    principalType: 'human',
    principalId: 'other-owner',
    role: 'owner',
    historyGrant: true,
    now: now()
  });
  const goal = await engine.createGoal(scope, sessionId, {
    goalId: newEntityId(),
    actor,
    objective: 'Complete the implementation and verify it',
    stopEpoch: 0,
    quota: { maxWakes: 3, maxElapsedMs },
    continuationPolicy: { intervalMs: 1000 },
    nextWake: now(),
    now: now()
  });
  return {
    core,
    store,
    admission,
    engine,
    service,
    database,
    goal,
    sessionId,
    submitRun,
    preflightEntered,
    release,
    advance: (ms: number) => {
      clock += ms;
    },
    now
  };
}

for (const kind of ['memory', 'sqlite'] as const)
  describe(`${kind} goal admission fence`, () => {
    it('waits for terminal input projection before admitting the next automatic wake', async () => {
      const f = await fixture(kind, 120_000);
      f.release();
      expect(await f.engine.wakeDue()).toEqual([{ goalId: f.goal.id, outcome: 'woken' }]);
      const [input] = await f.admission.listInputs(scope, f.sessionId);
      expect(input!.status).toBe('runtime_received');
      f.core.runs.observe((input!.claim as { claimedByRun: string }).claimedByRun, 'succeeded');
      // The execution port is idle, but its committed finish has not yet
      // converged. Admitting another wake now would invalidate that report.
      f.advance(1000);
      expect(await f.engine.wakeDue()).toEqual([
        { goalId: f.goal.id, outcome: 'waiting_for_idle' }
      ]);
      expect(f.submitRun).toHaveBeenCalledTimes(1);
      expect(
        await f.admission.markInputEvidence(scope, f.sessionId, input!.id, 'applied', {}, f.now())
      ).toBe(true);
      f.advance(30000);
      expect(await f.engine.wakeDue()).toEqual([
        { goalId: f.goal.id, outcome: 'waiting_for_idle' }
      ]);
      expect(f.submitRun).toHaveBeenCalledTimes(1);
      expect(
        await f.admission.markInputEvidence(scope, f.sessionId, input!.id, 'processed', {}, f.now())
      ).toBe(true);
      f.advance(30000);
      expect(await f.engine.wakeDue()).toEqual([{ goalId: f.goal.id, outcome: 'woken' }]);
      expect(f.submitRun).toHaveBeenCalledTimes(2);
    });

    it.each([
      'paused',
      'complete',
      'stopped',
      'stop_epoch',
      'role',
      'history',
      'deadline'
    ] as const)(
      'refuses a stale wake after %s changes during preflight, without spending a wake',
      async (change) => {
        const f = await fixture(kind);
        const pending = f.engine.wakeDue();
        await f.preflightEntered;
        try {
          if (change === 'paused' || change === 'complete' || change === 'stopped')
            await f.engine.controlGoal(scope, actor, f.sessionId, f.goal.id, {
              expectedRevision: f.goal.revision,
              status: change
            });
          else if (change === 'stop_epoch')
            await f.store.bumpStopEpoch(scope, f.sessionId, 0, f.now());
          else if (change === 'deadline') f.advance(60_000);
          else {
            expect(
              await f.store.removeMembership(scope, f.sessionId, 'human', actor.id, f.now())
            ).toEqual({ outcome: 'removed' });
            expect(
              await f.store.addMembership({
                ...scope,
                sessionId: f.sessionId,
                principalType: 'human',
                principalId: actor.id,
                role: change === 'role' ? 'viewer' : 'owner',
                historyGrant: change !== 'history',
                historyFromInputSeq: 2,
                now: f.now()
              })
            ).toMatchObject({ outcome: 'added' });
          }
        } finally {
          f.release();
        }
        expect(await pending).toEqual([{ goalId: f.goal.id, outcome: 'conflict' }]);
        expect(f.submitRun).not.toHaveBeenCalled();
        expect(await f.admission.listInputs(scope, f.sessionId)).toHaveLength(0);
        expect(
          await f.admission.getSubmission(
            scope.tenantId,
            'goal-continuation',
            `goal:${f.goal.id}:wake:1`
          )
        ).toBeNull();
        expect(
          (await f.store.listEvents(scope, f.sessionId, {})).events.filter(
            (e) => e.type === 'goal.woken'
          )
        ).toHaveLength(0);
        if (change === 'paused' || change === 'complete' || change === 'stopped')
          expect((await f.store.getGoal(scope, f.sessionId, f.goal.id))?.status).toBe(change);
        if (change === 'role' || change === 'history') {
          expect(await f.engine.wakeDue()).toEqual([
            { goalId: f.goal.id, outcome: 'submit_refused', message: '目标授权已失效。' }
          ]);
          expect((await f.store.getGoal(scope, f.sessionId, f.goal.id))?.status).toBe('stopped');
        }
        if (change === 'deadline') {
          expect(await f.engine.wakeDue()).toEqual([
            { goalId: f.goal.id, outcome: 'budget_exhausted' }
          ]);
          expect((await f.store.getGoal(scope, f.sessionId, f.goal.id))?.status).toBe(
            'budget_exhausted'
          );
        }
      }
    );

    it('requires a matching internal goal identity, bounded wake and due time before creating any input', async () => {
      const f = await fixture(kind);
      const session = (await f.store.getSession(scope, f.sessionId))!;
      const fence = {
        goalId: f.goal.id,
        revision: f.goal.revision,
        wake: 1,
        policyRevision: session.policyRevision,
        controlRevision: session.controlRevision
      };
      const ceiling = {
        historyFromInputSeq: f.goal.authorization!.historyFromInputSeq,
        onBehalfOf: { userId: actor.id, source: 'automation' },
        goalContinuation: fence
      };
      const request: AcceptSubmissionInput = {
        ...scope,
        sessionId: f.sessionId,
        actor: { type: 'service', id: 'goal-continuation', authorityCeiling: ceiling },
        submissionToken: `goal:${f.goal.id}:wake:1`,
        payloadDigest: 'goal-request',
        kind: 'advance',
        content: { text: 'Continue', goalId: f.goal.id, wake: 1 },
        now: f.now()
      };
      const other = newEntityId();
      await f.store.createSession({
        ...scope,
        sessionId: other,
        ownerType: 'human',
        ownerId: actor.id,
        title: 'Other',
        now: f.now()
      });
      for (const invalid of [
        { ...request, actor: { ...request.actor, authorityCeiling: {} } },
        { ...request, sessionId: other },
        { ...request, kind: 'queue' as const },
        { ...request, submissionToken: 'unbound-wake-token' },
        { ...request, now: new Date(base - 1) },
        { ...request, now: new Date(base + 60_000) },
        {
          ...request,
          actor: {
            ...request.actor,
            authorityCeiling: { ...ceiling, goalContinuation: { ...fence, wake: 4 } }
          },
          submissionToken: `goal:${f.goal.id}:wake:4`,
          content: { text: 'Continue', goalId: f.goal.id, wake: 4 }
        }
      ])
        expect(await f.admission.accept(invalid)).toEqual({ outcome: 'goal_state_changed' });
      expect(await f.admission.listInputs(scope, f.sessionId)).toHaveLength(0);
      expect(await f.admission.listInputs(scope, other)).toHaveLength(0);
      expect(await f.admission.accept(request)).toMatchObject({
        outcome: 'accepted',
        disposition: 'scheduled'
      });
    });

    it('persists trusted goal provenance and replays an accepted input after a pause without a second run', async () => {
      const f = await fixture(kind);
      f.release();
      expect(await f.engine.wakeDue()).toEqual([{ goalId: f.goal.id, outcome: 'woken' }]);
      const [input] = await f.admission.listInputs(scope, f.sessionId);
      expect(input?.authorityCeiling).toMatchObject({
        goalContinuation: { goalId: f.goal.id, revision: f.goal.revision, wake: 1 },
        onBehalfOf: { userId: actor.id, source: 'automation' }
      });
      const goal = (await f.store.getGoal(scope, f.sessionId, f.goal.id))!;
      await f.engine.controlGoal(scope, actor, f.sessionId, goal.id, {
        expectedRevision: goal.revision,
        status: 'paused'
      });
      const receipt = await f.service.submit(
        scope,
        { type: 'service', id: 'goal-continuation', authorityCeiling: input!.authorityCeiling },
        {
          sessionId: f.sessionId,
          submissionToken: `goal:${goal.id}:wake:1`,
          kind: 'advance',
          content: input!.content
        }
      );
      expect(receipt).toMatchObject({ ok: true, inputId: input!.id });
      expect(f.submitRun).toHaveBeenCalledTimes(1);
      expect(await f.admission.listInputs(scope, f.sessionId)).toHaveLength(1);
    });
  });

it('SQLite rechecks the goal inside the admission transaction and refuses a stale wake', async () => {
  const f = await fixture('sqlite');
  const { engine } = f.admission as LocalSessionAdmission;
  const original = engine.transact.bind(engine);
  let raced = false;
  const spy = vi.spyOn(engine, 'transact').mockImplementation(async (work) => {
    if (!raced) {
      raced = true;
      // The goal changes after the wake was prepared and before admission decides.
      await f.database!.query(
        "UPDATE session_goals SET status='paused',revision=revision+1 WHERE id=?",
        [f.goal.id]
      );
    }
    return original(work);
  });
  f.release();
  try {
    expect(await f.engine.wakeDue()).toEqual([{ goalId: f.goal.id, outcome: 'conflict' }]);
    expect(raced).toBe(true);
    expect(await f.admission.listInputs(scope, f.sessionId)).toHaveLength(0);
    expect(f.submitRun).not.toHaveBeenCalled();
    expect((await f.store.getSession(scope, f.sessionId))?.nextInputSeq).toBe(1);
    expect((await f.store.getGoal(scope, f.sessionId, f.goal.id))?.status).toBe('paused');
  } finally {
    spy.mockRestore();
  }
});
