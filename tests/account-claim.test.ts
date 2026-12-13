import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  AccountClaimError,
  AccountClaimExecutor,
  openSqliteAccountClaimStore,
  openSqliteSyncStateStore,
  SyncAccountClaimPort,
  planAccountClaim,
  type ClaimPreferencePort,
  type ClaimPrincipal,
  type SyncScope
} from '@keeco/session';

/**
 * Account-claim reference migration (source only; executed by A05 in the
 * isolated gate). A claim never re-binds a cursor, never replays an old
 * identity's pending write and never unions personal preferences.
 */

const from: ClaimPrincipal = {
  principal: { type: 'user', id: 'u-old' },
  accountId: 'a-old'
};
const to: ClaimPrincipal = {
  principal: { type: 'user', id: 'u-new' },
  accountId: 'a-new'
};

const scope: SyncScope = {
  tenantId: 't1',
  principal: from.principal,
  resourceKind: 'session',
  resourceId: ''
};

let dir: string;
let db: SqliteDatabase;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-account-claim-'));
  db = await SqliteDatabase.open(join(dir, 'claim.db'));
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

const store = async () => {
  const plans = await openSqliteAccountClaimStore(db);
  const state = await openSqliteSyncStateStore(db);
  return { plans, state };
};

const preferencePort = (): ClaimPreferencePort & { moved: string[] } => {
  const moved: string[] = [];
  return {
    moved,
    read: () => Promise.resolve(null),
    move: (source, target) => {
      moved.push(`${source}->${target}`);
      return Promise.resolve(true);
    }
  };
};

describe('planAccountClaim', () => {
  it('refuses an unproven identity and a same-account claim', () => {
    const unproven = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: false,
      checkpoints: [],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    expect(unproven.status).toBe('refused');

    const same = planAccountClaim({
      tenantId: 't1',
      from,
      to: { principal: to.principal, accountId: from.accountId },
      provenSameHuman: true,
      checkpoints: [],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    expect(same.status).toBe('refused');
  });

  it('keeps the target preference instead of unioning both', () => {
    const result = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: true,
      checkpoints: [],
      openIntents: [],
      fromPreference: { defaultModelId: 'm-old', defaultModelName: 'old' },
      toPreference: { defaultModelId: 'm-new', defaultModelName: 'new' },
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    if (result.status !== 'planned') throw new Error('expected a plan');
    expect(result.plan.steps.map((step) => step.action)).toEqual(['keep-target-preference']);
  });
});

describe('AccountClaimPlanStore.claimInFlight', () => {
  it('answers from durable plans/receipts — either side, failed stays in flight', async () => {
    const { plans } = await store();
    const planned = planAccountClaim({
      tenantId: 't-inflight',
      from: { principal: { type: 'user', id: 'u-s' }, accountId: 'a-src' },
      to: { principal: { type: 'user', id: 'u-d' }, accountId: 'a-dst' },
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'cp1', resourceKind: 'session', resourceId: 's1' }],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-18T00:00:00.000Z'
    });
    if (planned.status !== 'planned') throw new Error('expected a plan');
    const step = planned.plan.steps[0];
    if (!step) throw new Error('expected a step');
    const receipt = (status: 'failed' | 'applied') => ({
      planId: planned.plan.planId,
      stepId: step.stepId,
      action: step.action,
      ref: step.ref,
      status,
      recordedAt: status === 'failed' ? '2026-10-18T00:00:01.000Z' : '2026-10-18T00:00:02.000Z'
    });

    // Nothing stored yet: no claim for anyone.
    expect(await plans.claimInFlight('t-inflight', 'a-src')).toBe(false);

    expect(await plans.create(planned.plan)).toBe('created');
    // No receipt yet: the claim is in flight for BOTH sides — the source is
    // being superseded and the survivor is the target of the merge.
    expect(await plans.claimInFlight('t-inflight', 'a-src')).toBe(true);
    expect(await plans.claimInFlight('t-inflight', 'a-dst')).toBe(true);
    // Another account, and another tenant, never see this plan.
    expect(await plans.claimInFlight('t-inflight', 'a-other')).toBe(false);
    expect(await plans.claimInFlight('t-ops', 'a-src')).toBe(false);

    // A failed step is retryable, so it is not evidence of completion.
    await plans.recordReceipt(receipt('failed'));
    expect(await plans.claimInFlight('t-inflight', 'a-src')).toBe(true);

    // Every step settled ⇒ the claim is finished for both sides.
    await plans.recordReceipt(receipt('applied'));
    expect(await plans.claimInFlight('t-inflight', 'a-src')).toBe(false);
    expect(await plans.claimInFlight('t-inflight', 'a-dst')).toBe(false);
  });
});

describe('AccountClaimExecutor', () => {
  it('drops cursors, supersedes pending intents and moves preferences once', async () => {
    const { plans, state } = await store();
    const now = new Date('2026-10-17T00:00:00.000Z');
    await state.commitCursor(scope, 'cp', null, 'cursor-1', now);
    await state.saveIntent('t1', {
      requestKey: 'offline-1',
      digest: 'sha256:aaa',
      resourceKind: 'session',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'offline edit' },
      createdAt: now.toISOString(),
      principal: from.principal
    });
    const preferences = preferencePort();
    // Receipts are read back `ORDER BY recorded_at, step_id`; under a frozen
    // clock every receipt ties and the durable order degrades to step-id
    // order (drop < move < supersede), which is NOT execution order. A
    // ticking clock keeps the assertion about the sequence actually run.
    let ticks = 0;
    const tick = () => new Date(now.getTime() + ++ticks);
    const port = new SyncAccountClaimPort(state, preferences, tick);
    const executor = new AccountClaimExecutor(plans, port, tick);
    const intent = await state.findIntent('t1', 'offline-1');
    if (!intent) throw new Error('seed intent missing');

    const result = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'cp', resourceKind: 'session', resourceId: '' }],
      openIntents: [intent],
      fromPreference: { defaultModelId: 'm1', defaultModelName: 'one' },
      toPreference: null,
      createdAt: now.toISOString()
    });
    if (result.status !== 'planned') throw new Error('expected a plan');
    const run = await executor.execute(result.plan);
    expect(run.status).toBe('completed');
    expect(run.receipts.map((receipt) => receipt.action)).toEqual([
      'drop-checkpoint',
      'supersede-intent',
      'move-preference'
    ]);
    expect(await state.readCursor(scope, 'cp')).toBeNull();
    expect((await state.findIntent('t1', 'offline-1'))?.settled?.status).toBe('superseded');
    expect(preferences.moved).toEqual(['a-old->a-new']);

    // Re-running the same plan repeats nothing.
    const again = await executor.execute(result.plan);
    expect(again.status).toBe('completed');
    expect(preferences.moved).toHaveLength(1);
  });

  it('refuses a plan id that already carries another shape', async () => {
    const { plans } = await store();
    const preferences = preferencePort();
    const executor = new AccountClaimExecutor(plans, {
      dropCheckpoint: () => Promise.resolve(false),
      supersedeIntent: () => Promise.resolve(false),
      movePreference: () => preferences.move('a', 'b')
    });
    const base = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: true,
      checkpoints: [],
      openIntents: [],
      fromPreference: { defaultModelId: 'm1', defaultModelName: 'one' },
      toPreference: null,
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    if (base.status !== 'planned') throw new Error('expected a plan');
    await executor.execute(base.plan);
    const changed = { ...base.plan, digest: 'sha256:other', steps: [] };
    await expect(executor.execute(changed)).rejects.toBeInstanceOf(AccountClaimError);
  });

  it("supersedes only the source principal's intents — the survivor's queued writes stay", async () => {
    const { plans, state } = await store();
    const now = new Date('2026-10-17T00:00:00.000Z');
    const seed = (key: string, principal: { type: 'user' | 'device' | 'agent'; id: string }) =>
      state.saveIntent('t1', {
        requestKey: key,
        digest: `sha256:${key}`,
        resourceKind: 'session',
        resourceId: 's1',
        operation: 'upsert',
        payload: { key },
        createdAt: now.toISOString(),
        principal
      });
    await seed('offline-source', from.principal);
    await seed('offline-target', to.principal);

    // Attribution is a listing fact: a principal-filtered read never guesses.
    expect(
      (await state.listOpenIntents('t1', 10, from.principal)).map((row) => row.requestKey)
    ).toEqual(['offline-source']);
    expect(await state.listOpenIntents('t1', 10)).toHaveLength(2);

    const port = new SyncAccountClaimPort(state, preferencePort(), () => now);
    const executor = new AccountClaimExecutor(plans, port, () => now);
    const source = await state.findIntent('t1', 'offline-source');
    const target = await state.findIntent('t1', 'offline-target');
    if (!source || !target) throw new Error('seed intents missing');
    const result = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: true,
      checkpoints: [],
      // A tenant-wide enumeration is exactly the drift the principal binding
      // must catch: the survivor's row is in the plan but must not settle.
      openIntents: [source, target],
      fromPreference: null,
      toPreference: null,
      createdAt: now.toISOString()
    });
    if (result.status !== 'planned') throw new Error('expected a plan');
    const run = await executor.execute(result.plan);
    expect(run.status).toBe('partial');
    expect(run.receipts.map((receipt) => receipt.status)).toEqual(['applied', 'failed']);
    expect(run.receipts[1]?.detail).toContain('not queued by the principal');
    expect((await state.findIntent('t1', 'offline-source'))?.settled?.status).toBe('superseded');
    expect((await state.findIntent('t1', 'offline-target'))?.settled).toBeUndefined();
  });

  it('records a failing step and forward-completes on retry', async () => {
    const { plans } = await store();
    let attempts = 0;
    const executor = new AccountClaimExecutor(plans, {
      dropCheckpoint: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error('database busy'));
        return Promise.resolve(true);
      },
      supersedeIntent: () => Promise.resolve(true),
      movePreference: () => Promise.resolve(false)
    });
    const result = planAccountClaim({
      tenantId: 't1',
      from,
      to,
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'cp', resourceKind: 'session', resourceId: '' }],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    if (result.status !== 'planned') throw new Error('expected a plan');
    const first = await executor.execute(result.plan);
    expect(first.status).toBe('partial');
    expect(first.receipts[0]?.status).toBe('failed');
    const second = await executor.execute(result.plan);
    expect(second.status).toBe('completed');
    expect(second.receipts).toHaveLength(1);
    expect(second.receipts[0]?.status).toBe('applied');
  });
});

describe('account claim SQLite schema', () => {
  it('keeps plans and receipts written before instants became ISO text', async () => {
    const legacy = await SqliteDatabase.open(join(dir, 'legacy-claim.db'));
    try {
      await legacy.migrate('account-claim', 1, [
        {
          sql: `CREATE TABLE IF NOT EXISTS account_claim_plans (
          plan_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          record TEXT NOT NULL CHECK (json_valid(record)),
          created_at INTEGER NOT NULL
        )`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS account_claim_receipts (
          plan_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('applied','skipped','failed')),
          record TEXT NOT NULL CHECK (json_valid(record)),
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (plan_id, step_id)
        )`
        }
      ]);
      const planned = planAccountClaim({
        tenantId: 't-legacy',
        from,
        to,
        provenSameHuman: true,
        checkpoints: [{ checkpointId: 'cp', resourceKind: 'session', resourceId: '' }],
        openIntents: [],
        fromPreference: null,
        toPreference: null,
        createdAt: '2026-10-17T00:00:00.123Z'
      });
      if (planned.status !== 'planned') throw new Error('expected a plan');
      const step = planned.plan.steps[0]!;
      const failed = {
        planId: planned.plan.planId,
        stepId: step.stepId,
        action: step.action,
        ref: step.ref,
        status: 'failed' as const,
        recordedAt: '2026-10-17T00:00:01.000Z'
      };
      await legacy.transaction([
        {
          sql: 'INSERT INTO account_claim_plans VALUES (?,?,?,?,?)',
          params: [
            planned.plan.planId,
            't-legacy',
            planned.plan.digest,
            JSON.stringify(planned.plan),
            Date.parse(planned.plan.createdAt)
          ]
        },
        {
          sql: 'INSERT INTO account_claim_receipts VALUES (?,?,?,?,?)',
          params: [
            failed.planId,
            failed.stepId,
            'failed',
            JSON.stringify(failed),
            Date.parse(failed.recordedAt)
          ]
        }
      ]);

      const first = await openSqliteAccountClaimStore(legacy);
      expect((await first.read(planned.plan.planId))?.digest).toBe(planned.plan.digest);
      expect(await first.claimInFlight('t-legacy', to.accountId)).toBe(true);
      expect(
        (await legacy.query('SELECT created_at, from_account_id FROM account_claim_plans')).rows
      ).toEqual([{ created_at: '2026-10-17T00:00:00.123Z', from_account_id: from.accountId }]);

      const reopened = await openSqliteAccountClaimStore(legacy);
      expect(await reopened.recordReceipt({ ...failed, status: 'applied' })).toBe('recorded');
      expect(await reopened.claimInFlight('t-legacy', from.accountId)).toBe(false);
    } finally {
      await legacy.close();
    }
  });
});
