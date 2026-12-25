import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expectWaitingOn } from './helpers/expect-blocked-query.js';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { dispatched } from './helpers/run-connection-binding.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;

test('pins one connection across PostgreSQL hosts and refuses a claimant whose lease expires waiting for the run lock', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `run_connection_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const peer = createPool(database, () => {});
  try {
    await migrateTestSchema(pool, schema);
    const store = new PgRunStore(pool),
      other = new PgRunStore(peer);
    const claim = await dispatched(store, undefined, [
      {
        connectorId: 'sibling',
        connectionId: null,
        unbound: true,
        ownerAccountId: null,
        visibility: 'personal',
        accountLabel: null,
        grantedOperations: ['read']
      }
    ]);
    const input = {
      runId: claim.run.id,
      callId: claim.call.id,
      attemptId: claim.attempt.id,
      generation: claim.run.leaseGeneration,
      bindingDigest: claim.run.binding!.closureDigest,
      connectorId: 'fixture',
      selection: { kind: 'local' as const, connectionId: newEntityId() }
    };
    const results = await Promise.all([
      store.bindRunConnection(input),
      other.bindRunConnection({
        ...input,
        selection: { kind: 'local', connectionId: newEntityId() }
      })
    ]);
    expect(results[0]).not.toBeNull();
    expect(results[0]).toEqual(results[1]);
    expect(await other.getRunConnection(input.runId, input.connectorId)).toEqual(results[0]);
    const scope = { providerId: 'fixture-provider', connectorIds: ['fixture', 'sibling'] };
    const selection = results[0]!;
    expect(await other.getRunConnectionPin(input.runId, 'sibling', scope)).toEqual({ selection });
    const account = { scope, subject: newEntityId() };
    expect(await store.bindRunConnection({ ...input, selection, account })).toEqual(selection);
    expect(await other.getRunConnectionPin(input.runId, 'sibling', scope)).toEqual({
      selection,
      subject: account.subject
    });
    expect(
      await other.bindRunConnection({
        ...input,
        selection,
        account: { scope, subject: newEntityId() }
      })
    ).toBeNull();
    expect((await other.getRun(input.runId))!.binding).toEqual(claim.run.binding);
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [input.runId]);
      await blocker.query(
        "UPDATE agent_attempts SET lease_expires_at=clock_timestamp()+interval '600 milliseconds' WHERE id=$1",
        [input.attemptId]
      );
      let settled = false;
      const pending = other.bindRunConnection(input).finally(() => {
        settled = true;
      });
      try {
        await expectWaitingOn(blocker);
        expect(settled).toBe(false);
        await blocker.query('SELECT pg_sleep(0.65)');
        const expiry = await blocker.query(
          'SELECT lease_expires_at <= clock_timestamp() AS expired FROM agent_attempts WHERE id=$1',
          [input.attemptId]
        );
        expect(expiry.rows[0]?.expired).toBe(true);
      } finally {
        await blocker.query('COMMIT');
      }
      expect(await pending).toBeNull();
      expect(await other.getRunConnection(input.runId, input.connectorId)).toEqual(results[0]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  } finally {
    await peer.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);

test.each(['scope', 'lock', 'history', 'digest'] as const)(
  'preserves the PostgreSQL %s admission boundary',
  async (boundary) => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated database required');
    const schema = `run_pin_fence_${randomBytes(6).toString('hex')}`;
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {}),
      peer = createPool(database, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = new PgRunStore(pool);
      const claim = await dispatched(store);
      const input = {
        runId: claim.run.id,
        callId: claim.call.id,
        attemptId: claim.attempt.id,
        generation: claim.run.leaseGeneration,
        bindingDigest: claim.run.binding!.closureDigest,
        connectorId: 'fixture',
        selection: { kind: 'local' as const, connectionId: newEntityId() }
      };
      if (boundary === 'digest') {
        await store.bindRunConnection(input);
        await pool.query('UPDATE agent_run_connections SET binding_digest=$2 WHERE run_id=$1', [
          input.runId,
          'foreign-digest'
        ]);
        expect(await store.getRunConnection(input.runId, input.connectorId)).toBeNull();
        expect(await store.bindRunConnection(input)).toBeNull();
        return;
      }
      if (boundary === 'history') {
        await pool.query('DELETE FROM agent_run_connection_protocols WHERE run_id=$1', [
          input.runId
        ]);
        const duplicate = await store.submitRun({
          runId: claim.run.id,
          taskId: newEntityId(),
          tenantId: claim.run.tenantId,
          workspaceId: claim.run.workspaceId,
          authority: 'isolated',
          idempotencyKey: claim.run.id,
          idempotencyDigest: claim.run.id,
          prompt: '',
          tools: claim.run.input.tools,
          budget: claim.run.budget,
          binding: claim.run.binding,
          principal: claim.run.input.principal ?? null,
          history: null,
          now: new Date()
        });
        expect(duplicate.outcome).toBe('duplicate');
        expect(await store.bindRunConnection(input)).toBeNull();
        expect(await store.getRunConnection(input.runId, input.connectorId)).toBeNull();
        return;
      }
      if (boundary === 'scope') {
        const foreign = new PgRunStore(peer, { scope: 'foreign', localPublicationId: null });
        await expect(foreign.bindRunConnection(input)).rejects.toThrow(
          'Published plugin composition'
        );
        expect(await store.getRunConnection(input.runId, input.connectorId)).toBeNull();
        return;
      }
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM agent_attempts WHERE id=$1 FOR UPDATE', [
          input.attemptId
        ]);
        const pending = new PgRunStore(peer).bindRunConnection(input);
        // Capture rejection immediately so the intentionally broken lock order has no unhandled rejection.
        const result = pending.then(
          (value) => ({ value }),
          (error) => ({ error })
        );
        await expectWaitingOn(holder);
        let lockError: unknown = null;
        try {
          // Same lock order as applyReceipt/recoverExpired: attempt, then call, then run.
          await holder.query('SELECT id FROM agent_calls WHERE id=$1 FOR UPDATE', [input.callId]);
          await holder.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [input.runId]);
        } catch (error) {
          lockError = error;
        } finally {
          await holder.query('ROLLBACK');
        }
        const outcome = await result;
        expect(lockError).toBeNull();
        expect(outcome).toEqual({ value: input.selection });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    } finally {
      await peer.end();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);
