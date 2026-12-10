/**
 * US06 goal continuation (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §5.2): wakes go
 * through SessionService.submit with deterministic tokens, waits are durable
 * (session_goals.next_wake), the session stop epoch gates revival, quota vs
 * policy caps record budget exhaustion without claiming task completion, and a crash between submit
 * and wake-fact heals on the next pass without duplicating the input.
 *
 * Runs only with the isolated .local/test-database.yaml configuration.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { dropTestSchema } from './helpers/bounded-test-database.js';
import {
  PgSessionAdmission,
  SessionGoalContinuation,
  SessionFork,
  SessionService,
  type SessionActorRef,
  type SessionExecutionPort,
  type SessionGoalRecord,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return pool;
}

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};
const GOAL_ACTOR: SessionActorRef = {
  type: 'service',
  id: 'goal-continuation',
  authorityCeiling: {
    tenantId: TENANT,
    historyFromInputSeq: 0,
    onBehalfOf: { userId: actor.id, source: 'automation' }
  }
};

/** Creates real ledger rows so deliver()'s bindRun UPDATE finds them. */
class LedgerPort implements SessionExecutionPort {
  private seq = 0;
  refuseNextPreflight = false;
  beforePreflight?: () => Promise<void>;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    await this.beforePreflight?.();
    if (this.refuseNextPreflight) {
      this.refuseNextPreflight = false;
      return { ok: false as const, reason: 'model_admission_budget' };
    }
    return { ok: true as const };
  }
  async submitRun(input: { inputId: string }) {
    this.seq += 1;
    const runId = `run-${this.seq}-${input.inputId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
    await this.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', $4, $5, 'pending', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [runId, TENANT, WORKSPACE, `key-${runId}`, `digest-${runId}`]
    );
    return { outcome: 'created' as const, runId };
  }
  async cancelRun() {
    return true;
  }
}

interface Ctx {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  port: LedgerPort;
  service: SessionService;
  continuation: SessionGoalContinuation;
  clockMs: number;
  advanceClock: (ms: number) => void;
}

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');

function ctx(pool: Pool): Ctx {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const port = new LedgerPort(pool);
  let clockMs = BASE_MS;
  const now = () => new Date(clockMs);
  const service = new SessionService({ store, admission, execution: port, now });
  const continuation = new SessionGoalContinuation({
    store,
    goals: store,
    sessions: service,
    now
  });
  return {
    pool,
    store,
    admission,
    port,
    service,
    continuation,
    clockMs,
    advanceClock: (ms: number) => {
      clockMs += ms;
    }
  };
}

async function seedSession(c: Ctx): Promise<string> {
  const credential = await c.service.createDraft(TENANT, actor);
  const submitted = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text: 'seed',
    kind: 'advance'
  });
  if (!submitted.ok) throw new Error(`seed submit failed: ${submitted.message}`);
  await c.pool.query("UPDATE agent_runs SET status='succeeded' WHERE session_id=$1", [
    submitted.sessionId
  ]);
  await c.pool.query("UPDATE session_inputs SET status='processed' WHERE session_id=$1", [
    submitted.sessionId
  ]);
  return submitted.sessionId;
}

async function seedGoal(
  c: Ctx,
  sessionId: string,
  goalId: string,
  input: {
    nextWake?: Date | null;
    quota?: { maxWakes?: number; maxElapsedMs?: number } | null;
    continuationPolicy?: { intervalMs?: number; maxWakes?: number } | null;
  } = {}
): Promise<SessionGoalRecord> {
  return c.continuation.createGoal(scope, sessionId, {
    goalId,
    actor,
    objective: `目标 ${goalId}`,
    stopEpoch: 0, // carved from the session inside createGoal
    nextWake: input.nextWake !== undefined ? input.nextWake : new Date(BASE_MS - 1_000),
    quota: input.quota ?? null,
    continuationPolicy: input.continuationPolicy ?? null,
    now: new Date(c.clockMs)
  });
}

const eventsOf = async (c: Ctx, sessionId: string) =>
  (await c.store.listEvents(scope, sessionId, { limit: 1000 })).events;

describePg('US06 goal continuation', () => {
  it.each(['paused', 'stop_epoch', 'deadline', 'revoked'] as const)(
    'revalidates %s after preflight under the PostgreSQL admission lock',
    async (change) => {
      const c = ctx(await freshSchema('goal_fence'));
      const sessionId = await seedSession(c);
      await c.store.addMembership({
        tenantId: TENANT,
        sessionId,
        principalType: 'human',
        principalId: 'other-owner',
        role: 'owner',
        historyGrant: true,
        now: new Date(BASE_MS)
      });
      const goal = await seedGoal(c, sessionId, newEntityId(), {
        quota: { maxWakes: 3, maxElapsedMs: 60_000 }
      });
      c.port.beforePreflight = async () => {
        if (change === 'paused')
          await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
            expectedRevision: goal.revision,
            status: 'paused'
          });
        else if (change === 'stop_epoch')
          await c.store.bumpStopEpoch(scope, sessionId, 0, new Date(BASE_MS));
        else if (change === 'deadline') c.advanceClock(60_000);
        else
          expect(
            await c.store.removeMembership(scope, sessionId, 'human', actor.id, new Date(BASE_MS))
          ).toEqual({ outcome: 'removed' });
      };
      expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'conflict' }]);
      expect(
        (await c.admission.listInputs(scope, sessionId)).filter(
          (row) => row.actorId === 'goal-continuation'
        )
      ).toHaveLength(0);
      expect(
        await c.admission.getSubmission(TENANT, 'goal-continuation', `goal:${goal.id}:wake:1`)
      ).toBeNull();
      expect(
        (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken')
      ).toHaveLength(0);
      expect(
        (await c.pool.query('SELECT id FROM agent_runs WHERE session_id=$1', [sessionId])).rowCount
      ).toBe(1);
      if (change === 'paused')
        expect((await c.store.getGoal(scope, sessionId, goal.id))?.status).toBe('paused');
      if (change === 'deadline')
        expect(await c.continuation.wakeDue()).toEqual([
          { goalId: goal.id, outcome: 'budget_exhausted' }
        ]);
    }
  );

  it('waits on live work without queuing wakes, then admits exactly one continuation', async () => {
    const c = ctx(await freshSchema('goal_idle'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'idle-goal', {
      quota: { maxWakes: 3 },
      continuationPolicy: { intervalMs: 1000 }
    });
    await c.pool.query("UPDATE agent_runs SET status='running' WHERE session_id=$1", [sessionId]);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'waiting_for_idle' }
    ]);
    expect(
      (await c.admission.listInputs(scope, sessionId)).filter(
        (row) => row.actorId === 'goal-continuation'
      )
    ).toHaveLength(0);
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toMatchObject({ status: 'active' });
    await c.pool.query("UPDATE agent_runs SET status='succeeded' WHERE session_id=$1", [sessionId]);
    c.advanceClock(30_000);
    expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
    c.advanceClock(1000);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'waiting_for_idle' }
    ]);
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken')
    ).toHaveLength(1);
    // Terminal execution alone does not mean its finish receipt was projected.
    await c.pool.query("UPDATE agent_runs SET status='succeeded' WHERE session_id=$1", [sessionId]);
    c.advanceClock(30_000);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'waiting_for_idle' }
    ]);
    const wake = (await c.admission.listInputs(scope, sessionId)).find(
      (row) => row.actorId === 'goal-continuation'
    )!;
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        wake.id,
        'applied',
        {},
        new Date(BASE_MS + 61_000)
      )
    ).toBe(true);
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        wake.id,
        'processed',
        {},
        new Date(BASE_MS + 61_000)
      )
    ).toBe(true);
    c.advanceClock(30_000);
    expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
  });

  it('expires at the original deadline even while every wake waits for idle', async () => {
    const c = ctx(await freshSchema('goal_idle_deadline'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'busy-deadline', {
      quota: { maxWakes: 1, maxElapsedMs: 60_000 }
    });
    await c.pool.query("UPDATE agent_runs SET status='running' WHERE session_id=$1", [sessionId]);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'waiting_for_idle' }
    ]);
    c.advanceClock(30_000);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'waiting_for_idle' }
    ]);
    c.advanceClock(30_000);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'budget_exhausted' }
    ]);
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken')
    ).toHaveLength(0);
  });

  it('persists an elapsed deadline across restart and never admits an expired wake', async () => {
    const c = ctx(await freshSchema('us06goal'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'elapsed', {
      quota: { maxWakes: 10, maxElapsedMs: 60_000 },
      continuationPolicy: { intervalMs: 3_600_000 }
    });
    expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
    const persisted = await c.store.getGoal(scope, sessionId, goal.id);
    expect(persisted?.nextWake?.getTime()).toBe(BASE_MS + 60_000);
    // A fresh engine gets only durable state, with an already-running input.
    const restarted = new SessionGoalContinuation({
      store: c.store,
      goals: c.store,
      sessions: c.service,
      now: () => new Date(BASE_MS + 60_000)
    });
    const before = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    expect(await restarted.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'budget_exhausted' }]);
    expect(await c.admission.listInputs(scope, sessionId, { limit: 100 })).toEqual(before);
    expect((await c.store.getGoal(scope, sessionId, goal.id))?.status).toBe('budget_exhausted');
    expect(
      (await eventsOf(c, sessionId)).find((event) => event.type === 'goal.stopped')?.payload
    ).toMatchObject({ reason: 'quota_elapsed_time' });
  });

  it('counts paused time and rejects stale resume before exhausting an expired goal', async () => {
    const c = ctx(await freshSchema('us06goal'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'paused-expiry', {
      quota: { maxWakes: 10, maxElapsedMs: 60_000 }
    });
    const paused = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: goal.revision,
      status: 'paused'
    });
    c.advanceClock(60_000);
    await expect(
      c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
        expectedRevision: goal.revision,
        status: 'active'
      })
    ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
    expect((await c.store.getGoal(scope, sessionId, goal.id))?.status).toBe('paused');
    const exhausted = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: paused.revision,
      status: 'active'
    });
    expect(exhausted.status).toBe('budget_exhausted');
    expect(exhausted.nextWake).toBeNull();
    expect(await c.continuation.wakeDue()).toEqual([]);
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken')
    ).toHaveLength(0);
  });

  it('rejects invalid elapsed quotas and caps a distant first wake at the deadline', async () => {
    const c = ctx(await freshSchema('us06goal'));
    const sessionId = await seedSession(c);
    for (const maxElapsedMs of [0, -1, 59_999, NaN, Infinity, 60_000.5, 2_592_000_001]) {
      await expect(
        seedGoal(c, sessionId, 'invalid', { quota: { maxWakes: 1, maxElapsedMs } })
      ).rejects.toMatchObject({ code: 'goal_authorization_required' });
    }
    const goal = await seedGoal(c, sessionId, 'future-expiry', {
      quota: { maxWakes: 10, maxElapsedMs: 60_000 },
      nextWake: new Date(BASE_MS + 3_600_000)
    });
    expect(goal.nextWake?.getTime()).toBe(BASE_MS + 60_000);
    c.advanceClock(60_000);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'budget_exhausted' }
    ]);
  });

  it.each(['goal.woken', 'goal.stopped'])(
    'rolls back final wake, stop fact and goal CAS when %s fails',
    async (failedEvent) => {
      const pool = await freshSchema('goal_atomic');
      const c = ctx(pool);
      const sessionId = await seedSession(c);
      const goal = await seedGoal(c, sessionId, 'atomic', { quota: { maxWakes: 1 } });
      await pool.query(`CREATE FUNCTION refuse_wake() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type='${failedEvent}' THEN RAISE EXCEPTION 'injected wake failure'; END IF; RETURN NEW; END $$`);
      await pool.query(
        'CREATE TRIGGER refuse_wake BEFORE INSERT ON session_events FOR EACH ROW EXECUTE FUNCTION refuse_wake()'
      );
      expect((await c.continuation.wakeDue())[0]?.outcome).toBe('error');
      expect((await c.store.getGoal(scope, sessionId, goal.id))?.revision).toBe(goal.revision);
      expect(
        (await eventsOf(c, sessionId)).filter((e) =>
          ['goal.woken', 'goal.stopped'].includes(e.type)
        )
      ).toHaveLength(0);
      await pool.query('DROP TRIGGER refuse_wake ON session_events');
      expect((await c.continuation.wakeDue())[0]?.outcome).toBe('woken');
      expect(
        (await eventsOf(c, sessionId))
          .filter((e) => ['goal.woken', 'goal.stopped'].includes(e.type))
          .map((e) => e.type)
      ).toEqual(['goal.woken', 'goal.stopped']);
      expect((await c.store.getGoal(scope, sessionId, goal.id))?.status).toBe('budget_exhausted');
    }
  );

  it('moves paused goals out of the due queue and pauses a refused one-shot for explicit retry', async () => {
    const pool = await freshSchema('goal_backoff');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'paused', { quota: { maxWakes: 1 } });
    await pool.query('UPDATE sessions SET dispatch_paused=true WHERE id=$1', [sessionId]);
    expect((await c.continuation.wakeDue())[0]?.outcome).toBe('skipped_lifecycle');
    expect((await c.store.getGoal(scope, sessionId, goal.id))!.nextWake!.getTime()).toBeGreaterThan(
      BASE_MS
    );
    await pool.query('UPDATE sessions SET dispatch_paused=false WHERE id=$1', [sessionId]);
    c.advanceClock(31_000);
    c.port.refuseNextPreflight = true;
    expect((await c.continuation.wakeDue())[0]?.outcome).toBe('submit_refused');
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: { kind: 'admission_refused' }
    });
  });

  it('a natural goal waits out a paused session and a refused admission until an explicit continue', async () => {
    const pool = await freshSchema('goal_natural_pause');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'natural');
    expect(goal).toMatchObject({ status: 'active', quota: null, continuationPolicy: null });

    await pool.query('UPDATE sessions SET dispatch_paused=true WHERE id=$1', [sessionId]);
    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'skipped_lifecycle' }
    ]);
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: null
    });
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.stopped')
    ).toHaveLength(0);

    // Resuming the session alone does not restart the goal.
    await pool.query('UPDATE sessions SET dispatch_paused=false WHERE id=$1', [sessionId]);
    c.advanceClock(3_600_000);
    expect(await c.continuation.wakeDue()).toEqual([]);
    const resumed = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: goal.revision + 1,
      status: 'active'
    });
    expect(resumed).toMatchObject({ status: 'active', nextWake: new Date(BASE_MS + 3_600_000) });

    c.port.refuseNextPreflight = true;
    expect((await c.continuation.wakeDue())[0]?.outcome).toBe('submit_refused');
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: { kind: 'admission_refused' }
    });
    c.advanceClock(3_600_000);
    expect(await c.continuation.wakeDue()).toEqual([]);
    const retried = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: resumed.revision + 1,
      status: 'active'
    });
    expect(retried.attention).toBeNull();
    expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
    const woken = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken');
    expect(woken).toHaveLength(1);
    expect(woken[0]?.payload).toMatchObject({ goalId: goal.id, wake: 1 });
    // A natural goal waits for its round to settle, not for a paced interval.
    expect((await c.store.getGoal(scope, sessionId, goal.id))?.nextWake?.getTime()).toBe(
      BASE_MS + 7_200_000 + 300_000
    );
  });
  it('consumes a real draft credential with goal creation and replays without duplicating it', async () => {
    const c = ctx(await freshSchema('goal_draft'));
    const sessionId = await seedSession(c);
    const draft = await c.service.createDraft(TENANT, actor);
    const input = {
      goalId: draft.draftId,
      creationToken: draft.submissionToken,
      actor,
      objective: 'credential test',
      stopEpoch: 0,
      quota: { maxWakes: 1 },
      now: new Date(BASE_MS)
    };
    const first = await c.continuation.createGoal(scope, sessionId, input);
    expect(await c.continuation.creationId(scope, actor, sessionId, draft.submissionToken)).toBe(
      draft.draftId
    );
    const retry = await c.continuation.createGoal(scope, sessionId, input);
    expect(retry.id).toBe(first.id);
    expect(await c.store.listGoals(scope, sessionId)).toHaveLength(1);
    const credential = await c.pool.query(
      'SELECT consumed_at FROM session_drafts WHERE submission_token=$1',
      [draft.submissionToken]
    );
    expect(credential.rows[0].consumed_at).toEqual(new Date(BASE_MS));
    await expect(
      c.continuation.createGoal(scope, sessionId, { ...input, goalId: 'another-goal' })
    ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  });

  it('atomically consumes a real fork credential and retains it after a refused transaction', async () => {
    const c = ctx(await freshSchema('fork_draft'));
    const sessionId = await seedSession(c);
    const source = (await c.store.getSession(scope, sessionId))!;
    const draft = await c.service.createDraft(TENANT, actor);
    const forkInput = {
      sessionId: draft.draftId,
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerType: actor.type,
      ownerId: actor.id,
      title: 'branch',
      origin: {
        sourceSessionId: sessionId,
        throughSeq: 0,
        requestTitle: 'branch',
        contextRef: null,
        context: []
      },
      expectedPolicyRevision: source.policyRevision,
      creationToken: draft.submissionToken,
      now: new Date(BASE_MS)
    };
    await expect(
      c.store.createFork({ ...forkInput, expectedPolicyRevision: source.policyRevision + 1 })
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(
      (
        await c.pool.query('SELECT consumed_at FROM session_drafts WHERE submission_token=$1', [
          draft.submissionToken
        ])
      ).rows[0].consumed_at
    ).toBeNull();
    const forks = new SessionFork({ store: c.store, now: () => new Date(BASE_MS) });
    const request = {
      forkSessionId: forkInput.sessionId,
      creationToken: draft.submissionToken,
      title: 'branch',
      throughSeq: 0
    };
    expect(await forks.fork(scope, actor, sessionId, request)).toMatchObject({ outcome: 'forked' });
    expect(await forks.fork(scope, actor, sessionId, request)).toMatchObject({ outcome: 'replay' });
    expect(
      (
        await c.pool.query('SELECT consumed_at FROM session_drafts WHERE submission_token=$1', [
          draft.submissionToken
        ])
      ).rows[0].consumed_at
    ).toEqual(new Date(BASE_MS));
    expect((await c.store.getSession(scope, forkInput.sessionId))?.forkOrigin?.context).toEqual([]);
  });

  it('keeps the creator grant and stops waking after the creator is revoked', async () => {
    const c = ctx(await freshSchema('goal_grant'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'revoked-goal');
    expect(goal.authorization).toMatchObject({ principalId: actor.id, historyFromInputSeq: 0 });
    await c.store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'other-owner',
      role: 'owner',
      historyGrant: true,
      now: new Date(BASE_MS)
    });
    await c.store.removeMembership(scope, sessionId, 'human', actor.id, new Date(BASE_MS));
    expect((await c.continuation.wakeDue())[0]).toMatchObject({ outcome: 'submit_refused' });
    expect((await c.store.getGoal(scope, sessionId, goal.id))?.status).toBe('stopped');
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken')
    ).toHaveLength(0);
  });

  it('refuses divergent creation retries and revival of an ended goal', async () => {
    const c = ctx(await freshSchema('goal_identity'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'fixed-goal');
    expect((await seedGoal(c, sessionId, 'fixed-goal')).id).toBe(goal.id);
    await expect(
      c.continuation.createGoal(scope, sessionId, {
        goalId: goal.id,
        actor,
        objective: '不同目标',
        stopEpoch: 0,
        now: new Date(BASE_MS)
      })
    ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
    const stopped = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: goal.revision,
      status: 'stopped'
    });
    await expect(
      c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
        expectedRevision: stopped.revision,
        status: 'active'
      })
    ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  });

  it('wakes through admission: input + goal.woken fact + scheduled next wake', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    await seedGoal(c, sessionId, 'g1', {
      // The tightened contract requires an explicit finite quota; the paced
      // interval policy plans recurring wakes well inside it.
      quota: { maxWakes: 10 },
      continuationPolicy: { intervalMs: 60_000 }
    });

    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'woken' }]);

    // The wake landed as a REAL input from the service actor.
    const inputs = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    const wakeInput = inputs.find((row) => row.actorId === 'goal-continuation');
    expect(wakeInput?.kind).toBe('advance');
    expect(wakeInput?.content).toEqual({
      text: '[goal continuation 1] 目标 g1',
      goalId: 'g1',
      wake: 1
    });

    // One durable wake fact, carrying the input it produced.
    const woken = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken');
    expect(woken).toHaveLength(1);
    expect((woken[0]?.payload as { goalId?: string; wake?: number }).goalId).toBe('g1');
    expect((woken[0]?.payload as { wake?: number }).wake).toBe(1);
    expect((woken[0]?.payload as { inputId?: string }).inputId).toBe(wakeInput?.id);

    // The interval policy paces the next wake; the goal stays active.
    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    expect(goal?.status).toBe('active');
    expect(goal?.nextWake?.getTime()).toBe(new Date(c.clockMs + 60_000).getTime());
  });

  it('skips a goal whose next wake is in the future', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    await seedGoal(c, sessionId, 'g1', { nextWake: new Date(BASE_MS + 3_600_000) });

    expect(await c.continuation.wakeDue()).toEqual([]); // not due — never scanned
    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    const outcome = await c.continuation.wakeOne(scope, sessionId, goal!, new Date(c.clockMs));
    expect(outcome).toEqual({ goalId: 'g1', outcome: 'skipped_not_due' });
  });

  it('stops with budget_exhausted when the continuation policy max is reached', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    // A planned wake count is not evidence that the objective was achieved.
    await seedGoal(c, sessionId, 'g1', {
      quota: { maxWakes: 5 },
      continuationPolicy: { maxWakes: 1 }
    });

    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'woken' }]);

    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    expect(goal?.status).toBe('budget_exhausted');
    expect(goal?.nextWake).toBeNull();
    const stopped = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({
      goalId: 'g1',
      status: 'budget_exhausted',
      reason: 'policy_max_wakes'
    });
    // Terminal goals never re-enter the due scan.
    expect(await c.continuation.wakeDue()).toEqual([]);
    const confirmed = await c.continuation.controlGoal(scope, actor, sessionId, 'g1', {
      expectedRevision: goal!.revision,
      status: 'complete'
    });
    expect(confirmed.status).toBe('complete');
  });

  it('stops with budget_exhausted when the hard quota max is reached', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    await seedGoal(c, sessionId, 'g1', { quota: { maxWakes: 1 } });

    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'woken' }]);

    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    expect(goal?.status).toBe('budget_exhausted');
    const stopped = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.stopped');
    expect(stopped[0]?.payload).toMatchObject({
      goalId: 'g1',
      status: 'budget_exhausted',
      reason: 'quota_max_wakes'
    });
  });

  it('gates revival on the stop epoch: a pre-stop goal stops when the epoch advanced', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    await seedGoal(c, sessionId, 'g1', { quota: { maxWakes: 5 } });

    // A stop/continue cycle bumped the session's epoch after the goal was carved.
    const bumped = await c.store.bumpStopEpoch(scope, sessionId, 0, new Date(c.clockMs));
    expect(bumped.outcome).toBe('bumped');

    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'skipped_stop_epoch' }]);
    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    expect(goal?.status).toBe('stopped');
    const stopped = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.stopped');
    expect(stopped[0]?.payload).toMatchObject({
      goalId: 'g1',
      status: 'stopped',
      reason: 'stop_epoch_advanced'
    });
    // The wake never reached admission.
    const inputs = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    expect(inputs.filter((row) => row.actorId === 'goal-continuation')).toHaveLength(0);
  });

  it('a pre-stop natural goal pauses when the epoch advanced and resumes under the new one', async () => {
    const c = ctx(await freshSchema('goal_natural_epoch'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'natural');
    expect((await c.store.bumpStopEpoch(scope, sessionId, 0, new Date(c.clockMs))).outcome).toBe(
      'bumped'
    );

    expect(await c.continuation.wakeDue()).toEqual([
      { goalId: goal.id, outcome: 'skipped_stop_epoch' }
    ]);
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'paused',
      stopEpoch: 0,
      nextWake: null,
      attention: null
    });
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.stopped')
    ).toHaveLength(0);
    expect(await c.continuation.wakeDue()).toEqual([]);

    const resumed = await c.continuation.controlGoal(scope, actor, sessionId, goal.id, {
      expectedRevision: goal.revision + 1,
      status: 'active'
    });
    expect(resumed).toMatchObject({
      status: 'active',
      stopEpoch: 1,
      nextWake: new Date(c.clockMs)
    });
    expect(resumed.authorization).not.toHaveProperty('round');
    expect(await c.continuation.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
    const inputs = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    expect(inputs.filter((row) => row.actorId === 'goal-continuation')).toHaveLength(1);
  });

  it('heals a crash between submit and wake-fact: the deterministic token replays the same input', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, 'g1', { quota: { maxWakes: 5 } });

    // Crash window: the engine's submit committed, but the goal.woken fact and
    // the goal-row update did not. Replay the exact token + content the engine
    // derives for wake 1 (same key order — the digest is a plain stringify).
    const manual = await c.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      {
        ...GOAL_ACTOR,
        authorityCeiling: {
          ...(GOAL_ACTOR.authorityCeiling as object),
          historyFromInputSeq: goal.authorization!.historyFromInputSeq,
          goalContinuation: {
            goalId: goal.id,
            revision: goal.revision,
            wake: 1,
            policyRevision: (await c.store.getSession(scope, sessionId))!.policyRevision,
            controlRevision: (await c.store.getSession(scope, sessionId))!.controlRevision
          }
        }
      },
      {
        submissionToken: 'goal:g1:wake:1',
        sessionId,
        kind: 'advance',
        content: { text: `[goal continuation 1] ${goal.objective}`, goalId: 'g1', wake: 1 }
      }
    );
    expect(manual.ok).toBe(true);

    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'woken' }]);

    // Exactly ONE wake input exists — the replay returned the original, and no
    // second input was admitted.
    const inputs = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    const wakeInputs = inputs.filter((row) => row.actorId === 'goal-continuation');
    expect(wakeInputs).toHaveLength(1);
    const woken = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken');
    expect(woken).toHaveLength(1);
    expect((woken[0]?.payload as { inputId?: string }).inputId).toBe(
      manual.ok ? manual.inputId : ''
    );
  });

  it('a refused admission pauses until explicit retry without spending a wake', async () => {
    const pool = await freshSchema('us06goal');
    const c = ctx(pool);
    const sessionId = await seedSession(c);
    await seedGoal(c, sessionId, 'g1', {
      quota: { maxWakes: 5 },
      continuationPolicy: { intervalMs: 60_000 }
    });

    c.port.refuseNextPreflight = true;
    const refused = await c.continuation.wakeDue();
    expect(refused).toEqual([
      { goalId: 'g1', outcome: 'submit_refused', message: expect.any(String) }
    ]);

    // No input or wake fact; the goal waits for explicit human recovery.
    const inputs = await c.admission.listInputs(scope, sessionId, { limit: 100 });
    expect(inputs.filter((row) => row.actorId === 'goal-continuation')).toHaveLength(0);
    const goal = await c.store.getGoal(scope, sessionId, 'g1');
    expect(goal?.status).toBe('paused');
    expect(goal?.nextWake).toBeNull();
    expect(goal?.attention).toMatchObject({ kind: 'admission_refused' });

    // Scheduler passes cannot retry until the user explicitly resumes.
    c.advanceClock(61_000);
    expect(await c.continuation.wakeDue()).toEqual([]);
    await c.continuation.controlGoal(scope, actor, sessionId, 'g1', {
      expectedRevision: goal!.revision,
      status: 'active'
    });
    expect((await c.store.getGoal(scope, sessionId, 'g1'))?.attention).toBeNull();
    const outcomes = await c.continuation.wakeDue();
    expect(outcomes).toEqual([{ goalId: 'g1', outcome: 'woken' }]);
    const woken = (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.woken');
    expect(woken).toHaveLength(1);
    expect((woken[0]?.payload as { wake?: number }).wake).toBe(1);
  });
});

describePg('goal completion persistence', () => {
  it('fences new session state and commits completion provenance with its event atomically', async () => {
    const c = ctx(await freshSchema('goal_completion'));
    const sessionId = await seedSession(c);
    const goal = await seedGoal(c, sessionId, newEntityId());
    const session = (await c.store.getSession(scope, sessionId))!;
    const completion = {
      kind: 'user_confirmed' as const,
      confirmedBy: actor.id,
      reportedAt: new Date(BASE_MS).toISOString()
    };
    const eventId = `goal:${goal.id}:complete`;
    const patch = {
      expectedRevision: goal.revision,
      status: 'complete' as const,
      nextWake: null,
      completion,
      now: new Date(BASE_MS),
      sessionFence: {
        policyRevision: session.policyRevision,
        controlRevision: session.controlRevision,
        stopEpoch: session.stopEpoch,
        nextInputSeq: session.nextInputSeq
      },
      event: {
        eventId,
        type: 'goal.updated',
        itemId: `goal:${goal.id}`,
        source: { kind: 'session' as const, id: sessionId, eventId },
        actor,
        payload: { goalId: goal.id, status: 'complete', completion },
        occurredAt: new Date(BASE_MS)
      }
    };
    await c.pool.query('UPDATE sessions SET next_input_seq=next_input_seq+1 WHERE id=$1', [
      sessionId
    ]);
    await expect(c.store.updateGoal(scope, sessionId, goal.id, patch)).rejects.toMatchObject({
      code: 'goal_revision_conflict'
    });
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toEqual(goal);
    patch.sessionFence.nextInputSeq++;
    await c.pool.query(
      "CREATE FUNCTION fail_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='goal.updated' THEN RAISE EXCEPTION 'completion fixture'; END IF; RETURN NEW; END $$"
    );
    await c.pool.query(
      'CREATE TRIGGER fail_completion BEFORE INSERT ON session_events FOR EACH ROW EXECUTE FUNCTION fail_completion()'
    );
    await expect(c.store.updateGoal(scope, sessionId, goal.id, patch)).rejects.toThrow(
      'completion fixture'
    );
    expect(await c.store.getGoal(scope, sessionId, goal.id)).toEqual(goal);
    await c.pool.query('DROP TRIGGER fail_completion ON session_events');
    await c.store.updateGoal(scope, sessionId, goal.id, patch);
    expect(await pgSessionStore(c.pool).getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'complete',
      completion
    });
    expect(
      (await eventsOf(c, sessionId)).filter((event) => event.type === 'goal.updated')
    ).toHaveLength(1);
  });
});
