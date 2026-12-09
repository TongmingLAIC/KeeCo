import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  InMemoryRunStore,
  PgRunStore,
  checkCallBudget,
  checkAttemptBudget,
  driverCommitBudgetExceeded,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});
const budget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60_000 };
async function pgFixture() {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Test PostgreSQL required');
  const schema = `child_budget_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  close.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return { store: new PgRunStore(pool), pool };
}
async function seed(store: RunStore, id: string, limits = budget, now = new Date()) {
  const result = await store.submitRun({
    runId: id,
    taskId: `task-${id}`,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    authority: 'local',
    idempotencyKey: id,
    idempotencyDigest: id,
    prompt: 'work',
    tools: [],
    budget: limits,
    binding: null,
    principal: null,
    history: null,
    now
  });
  if (result.outcome !== 'created') throw new Error('seed failed');
  await store.advanceDriver(id, 0, { status: 'running' }, now);
  return (await store.getRun(id))!;
}
function call(store: RunStore, id: string, number: number, now = new Date()) {
  return store.createCall({
    runId: id,
    callId: `${id}:call:${number}`,
    kind: 'model',
    capabilityId: 'model.generate',
    capabilityVersion: '1.0.0',
    input: {},
    idempotencyKey: `${id}:${number}`,
    sideEffect: 'none',
    deadlineAt: null,
    now
  });
}
function contract(name: string, make: () => Promise<{ store: RunStore }>, enabled = true) {
  (enabled ? describe : describe.skip)(name, () => {
    it('reserves concurrent children once and bounds all parent plus child calls', async () => {
      const { store } = await make();
      const now = new Date();
      await seed(store, 'parent', budget, now);
      expect((await call(store, 'parent', 0, now)).outcome).toBe('created');
      const requested = { ...budget, maxCalls: 4, maxAttemptsPerCall: 1 };
      const [a, replay, b] = await Promise.all([
        store.reserveChildBudget!('tenant', 'parent', 'a', requested, now),
        store.reserveChildBudget!('tenant', 'parent', 'a', requested, now),
        store.reserveChildBudget!('tenant', 'parent', 'b', requested, now)
      ]);
      expect(a).toEqual(replay);
      expect(a?.budget).toEqual(requested);
      expect(b?.budget.maxCalls).toBe(4);
      expect(await store.reserveChildBudget!('tenant', 'parent', 'c', requested, now)).toBeNull();
      expect(
        await store.reserveChildBudget!('other-tenant', 'parent', 'a', requested, now)
      ).toBeNull();
      expect((await call(store, 'parent', 1, now)).outcome).toBe('created');
      expect(await call(store, 'parent', 2, now)).toMatchObject({
        outcome: 'rejected',
        reason: 'budget'
      });
      for (const [id, reserved] of [
        ['child-a', a!],
        ['child-b', b!]
      ] as const) {
        await seed(store, id, reserved.budget as typeof budget, now);
        for (let n = 0; n < 4; n++) expect((await call(store, id, n, now)).outcome).toBe('created');
        expect(await call(store, id, 4, now)).toMatchObject({
          outcome: 'rejected',
          reason: 'budget'
        });
      }
      const runs = await Promise.all(
        ['parent', 'child-a', 'child-b'].map((id) => store.getRun(id))
      );
      expect(runs.reduce((sum, run) => sum + run!.usage.callsCreated, 0)).toBe(10);
      expect(runs[0]!.usage.childCallsReserved).toBe(8);
    });
    it('keeps the absolute deadline stable on replay and intersects child limits', async () => {
      const { store } = await make();
      const now = new Date();
      const parent = await seed(store, 'deadline', budget, now);
      const requested = { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 5000 };
      const first = await store.reserveChildBudget!('tenant', parent.id, 'a', requested, now);
      expect(first).toEqual({ budget: requested, deadlineAt: now.getTime() + 5000 });
      expect(
        await store.reserveChildBudget!(
          'tenant',
          parent.id,
          'a',
          requested,
          new Date(now.getTime() + 4000)
        )
      ).toEqual(first);
      const child: RunRecord = {
        ...parent,
        budget: first!.budget,
        createdAt: new Date(now.getTime() + 4000),
        input: {
          ...parent.input,
          sessionContext: {
            sessionId: 's',
            policyRevision: 0,
            digest: 'd',
            sourceInputSeq: 1,
            sections: [],
            budgetDeadlineAt: first!.deadlineAt!
          }
        }
      };
      expect(checkCallBudget(child, new Date(now.getTime() + 5000))).toEqual({
        ok: false,
        reason: 'deadline'
      });
      const created = await call(store, parent.id, 0, now);
      if (created.outcome !== 'created') throw new Error('Expected a persisted call fixture');
      expect(checkAttemptBudget(child, created.call, new Date(now.getTime() + 5000))).toEqual({
        ok: false,
        reason: 'deadline'
      });
      expect(
        driverCommitBudgetExceeded(child, {
          runId: child.id,
          expectedVersion: child.driverVersion,
          expectedGeneration: child.leaseGeneration,
          patch: { driverState: child.driverState },
          calls: [
            {
              callId: `${child.id}:next`,
              kind: 'model',
              capabilityId: 'model.generate',
              capabilityVersion: '1.0.0',
              input: {},
              idempotencyKey: `${child.id}:next`,
              sideEffect: 'none',
              deadlineAt: null
            }
          ],
          now: new Date(now.getTime() + 5000)
        })
      ).toBe(true);
      const constrained = await store.reserveChildBudget!(
        'tenant',
        parent.id,
        'b',
        { ...budget, maxAttemptsPerCall: 9, runDeadlineMs: 80_000 },
        new Date(now.getTime() + 1000)
      );
      expect(constrained?.budget.maxAttemptsPerCall).toBe(3);
      expect(constrained?.deadlineAt).toBe(now.getTime() + 60_000);
      expect(
        await store.reserveChildBudget!(
          'tenant',
          parent.id,
          'late',
          requested,
          new Date(now.getTime() + 59_500)
        )
      ).toBeNull();
    });
  });
}
contract('in-memory child budget ledger', async () => ({ store: new InMemoryRunStore() }));
contract('PostgreSQL child budget ledger', pgFixture, existsSync('.local/test-database.yaml'));

(existsSync('.local/test-database.yaml') ? describe : describe.skip)(
  'Harness dispatch child budget ledger',
  () => {
    async function owner(pool: Pool, runId: string) {
      const ledger = new PgRunLedgerPort(pool);
      const identity = {
        tenantId: 'tenant',
        conversationId: `conversation-${runId}`,
        runId,
        runtimeSessionId: `runtime-${runId}`,
        publicationId: 'publication',
        generationId: 'generation',
        createdAt: new Date().toISOString()
      };
      const claim = await ledger.claimWriter(identity);
      if (!claim.claimed) throw new Error('writer claim failed');
      return { ledger, ownership: { ...identity, writerFence: claim.fence } };
    }
    it('serializes native dispatch against reservations, counts historical calls and preserves replay', async () => {
      const { store, pool } = await pgFixture();
      await seed(store, 'native', { ...budget, maxCalls: 4 });
      await pool.query("UPDATE agent_runs SET execution_kind='harness' WHERE id='native'");
      const { ledger, ownership } = await owner(pool, 'native');
      const dispatch = (number: number) =>
        ledger.beginDispatch({
          ownership,
          callId: `native:${number}`,
          attemptId: `attempt:${number}`,
          kind: 'model',
          providerOrTool: 'provider'
        });
      expect(await dispatch(0)).toMatchObject({ state: 'new' });
      // Model an old Harness row whose correlation exists but usage was not charged.
      await pool.query("UPDATE agent_runs SET usage='{}'::jsonb WHERE id='native'");
      const [reservation, fresh] = await Promise.all([
        store.reserveChildBudget(
          'tenant',
          'native',
          'child',
          { ...budget, maxCalls: 2 },
          new Date()
        ),
        dispatch(1)
      ]);
      expect(fresh).toMatchObject({ state: 'new' });
      expect(reservation?.budget.maxCalls).toBeGreaterThanOrEqual(1);
      const parent = (await store.getRun('native'))!;
      expect(parent.usage.callsCreated).toBe(2);
      expect(parent.usage.callsCreated + parent.usage.childCallsReserved!).toBeLessThanOrEqual(4);
      // Fill the unreserved remainder; no additional effect may exceed the ceiling.
      await dispatch(2);
      expect(await dispatch(3)).toMatchObject({ state: 'refused', reason: 'budget_exhausted' });
      expect(await dispatch(0)).not.toMatchObject({ state: 'new' });
      const afterReplay = (await store.getRun('native'))!;
      expect(afterReplay.usage.callsCreated + afterReplay.usage.childCallsReserved!).toBe(4);
      await seed(store, 'native-child', reservation!.budget as typeof budget);
      for (let n = 0; n < reservation!.budget.maxCalls!; n++)
        expect((await call(store, 'native-child', n)).outcome).toBe('created');
      expect(await call(store, 'native-child', 10)).toMatchObject({
        outcome: 'rejected',
        reason: 'budget'
      });
      expect(
        afterReplay.usage.callsCreated + (await store.getRun('native-child'))!.usage.callsCreated
      ).toBe(4);
    });
    it('refuses native calls at the inherited absolute deadline even if child creation was delayed', async () => {
      const { store, pool } = await pgFixture();
      await seed(store, 'expired');
      await pool.query(
        `UPDATE agent_runs SET input=jsonb_set(input,'{sessionContext}', $1::jsonb) WHERE id='expired'`,
        [JSON.stringify({ budgetDeadlineAt: Date.now() - 1 })]
      );
      const { ledger, ownership } = await owner(pool, 'expired');
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: 'late',
          attemptId: 'late',
          kind: 'model',
          providerOrTool: 'provider'
        })
      ).toMatchObject({ state: 'refused' });
      expect((await store.getRun('expired'))!.usage.callsCreated).toBe(0);
    });
  }
);
