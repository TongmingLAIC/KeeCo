import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { scanBridgeRecoverableRuns } from '../packages/execution-plane/src/harness/recovery-scan.js';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const schema = `harness_state_${newEntityId().replaceAll('-', '')}`;

describe.skipIf(!existsSync(configPath))(
  'Harness state barriers on an isolated PostgreSQL schema',
  () => {
    let pool: Pool;
    let store: PgRunStore;
    let ledger: PgRunLedgerPort;
    beforeAll(async () => {
      const config = await loadConfig(configPath);
      if (!config.database) throw Error('Test database is not configured');
      pool = createPool({ ...config.database, schema, maxConnections: 3 }, () => undefined);
      await migrateTestSchema(pool, schema);
      store = new PgRunStore(pool);
      ledger = new PgRunLedgerPort(pool);
    });
    afterAll(async () => {
      if (!pool) return;
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    async function claimedRun() {
      const runId = newEntityId(),
        tenantId = newEntityId();
      expect(
        (
          await store.submitRun({
            runId,
            taskId: newEntityId(),
            tenantId,
            workspaceId: newEntityId(),
            authority: 'test',
            idempotencyKey: runId,
            idempotencyDigest: runId,
            prompt: 'isolated test',
            tools: [],
            budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60_000 },
            binding: null,
            principal: null,
            history: null,
            now: new Date()
          })
        ).outcome
      ).toBe('created');
      const input = {
        tenantId,
        conversationId: newEntityId(),
        runId,
        runtimeSessionId: newEntityId(),
        publicationId: newEntityId(),
        generationId: newEntityId(),
        createdAt: new Date().toISOString()
      };
      const claim = await ledger.claimQueuedRun(input);
      if (!claim.claimed) throw Error(`Claim failed: ${claim.reason}`);
      return { ...input, writerFence: claim.fence };
    }
    const intent = {
      arguments: {},
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'external-unknown' as const,
      executionPin: { capability: 'test.effect' }
    };

    it('defers a dead parent until its submitted child graph is terminal', async () => {
      const parent = await claimedRun();
      const child = await claimedRun();
      await pool.query("UPDATE agent_runs SET execution_kind='harness' WHERE id=$1", [
        parent.runId
      ]);
      await ledger.beginDispatch({
        ownership: parent,
        callId: 'tool:plan',
        attemptId: 'plan',
        providerOrTool: 'agent.executePlan',
        kind: 'tool',
        intent: {
          childWait: 'session-plan-v1',
          executionPin: { capability: 'agent.executePlan' },
          sideEffect: 'idempotent',
          schemaDigest: 'test',
          arguments: {}
        }
      });
      await pool.query(
        'UPDATE agent_runs SET parent_run_id=$1,tenant_id=$2,binding=$3::jsonb WHERE id=$4',
        [
          parent.runId,
          parent.tenantId,
          JSON.stringify({ graph: { fragment: { callId: 'plan' } } }),
          child.runId
        ]
      );
      await ledger.releaseWriter(parent);
      expect(
        (await scanBridgeRecoverableRuns(pool, parent.publicationId)).map((run) => run.runId)
      ).not.toContain(parent.runId);
      await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [child.runId]);
      expect(
        (await scanBridgeRecoverableRuns(pool, parent.publicationId)).map((run) => run.runId)
      ).toContain(parent.runId);
      await ledger.releaseWriter(child);
    });

    it('replays a committed receipt under the new fence while rejecting the old holder’s delayed confirmation', async () => {
      const ownership = await claimedRun();
      const dispatch = {
        ownership,
        callId: newEntityId(),
        attemptId: newEntityId(),
        kind: 'tool' as const,
        providerOrTool: 'test.effect',
        intent
      };
      expect((await ledger.beginDispatch(dispatch)).state).toBe('new');
      const record = { ...dispatch, runId: ownership.runId, writerFence: ownership.writerFence };
      const receipt = { outcome: 'succeeded' as const, result: { value: 'written once' } };
      await ledger.recordReceipt(record, receipt); // Commit succeeded; caller has not received confirmation.
      await ledger.releaseWriter(ownership);
      const next = await ledger.claimWriter(ownership);
      expect(next.claimed).toBe(true);
      expect(next.fence).not.toBe(ownership.writerFence);
      await expect(ledger.recordReceipt(record, receipt)).rejects.toThrow();
      await expect(
        ledger.recordReceipt(record, { outcome: 'failed', reason: 'old transport error' })
      ).rejects.toThrow();
      expect(
        await ledger.beginDispatch({
          ...dispatch,
          ownership: { ...ownership, writerFence: next.fence },
          attemptId: newEntityId()
        })
      ).toMatchObject({ state: 'completed', receipt });
      const stored = await ledger.loadCorrelations(ownership.runId);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.receipt).toEqual(receipt);
      await ledger.releaseWriter({ ...ownership, writerFence: next.fence });
    });

    it.each(['max-tokens', 'stop'] as const)(
      'settles %s receipts honestly and replays without redispatch',
      async (kind) => {
        const ownership = await claimedRun();
        const dispatch = {
          ownership,
          callId: newEntityId(),
          attemptId: newEntityId(),
          kind: 'model' as const,
          providerOrTool: 'model'
        };
        expect((await ledger.beginDispatch(dispatch)).state).toBe('new');
        const receipt = {
          outcome: 'succeeded' as const,
          result: { text: 'tail', outputText: 'prefix tail', finish: { kind } }
        };
        await ledger.recordReceipt(
          { ...dispatch, runId: ownership.runId, writerFence: ownership.writerFence },
          receipt
        );
        for (let replay = 0; replay < 3; replay++)
          expect(
            await ledger.beginDispatch({ ...dispatch, attemptId: newEntityId() })
          ).toMatchObject({ state: 'completed', receipt });
        await ledger.settleBridgedRun(ownership.runId, {
          output: null,
          writerFence: ownership.writerFence
        });
        expect(await store.getRun(ownership.runId)).toMatchObject(
          kind === 'stop' ? { status: 'succeeded', output: 'prefix tail' } : { status: 'failed' }
        );
        expect(await ledger.loadCorrelations(ownership.runId)).toHaveLength(2); // One model call and one settlement receipt.
        await ledger.releaseWriter(ownership);
      }
    );

    it('never settles a run with another live run’s writer fence', async () => {
      const target = await claimedRun();
      const other = await claimedRun();
      expect(
        await ledger.settleBridgedRun(target.runId, {
          output: null,
          writerFence: other.writerFence
        })
      ).toMatchObject({ settled: false, blocked: 'writer-lost' });
      expect((await store.getRun(target.runId))?.status).toBe('running');
      expect(await ledger.loadCorrelations(target.runId)).toHaveLength(0);
      await ledger.releaseWriter(target);
      await ledger.releaseWriter(other);
    });

    it('rechecks a concurrently released fence after acquiring the mapping lock', async () => {
      const ownership = await claimedRun();
      const locker = await pool.connect();
      let settlement: ReturnType<PgRunLedgerPort['settleBridgedRun']> | undefined;
      try {
        await locker.query('BEGIN');
        await locker.query('SELECT 1 FROM agent_session_mappings WHERE run_id=$1 FOR UPDATE', [
          ownership.runId
        ]);
        let finished = false;
        settlement = ledger
          .settleBridgedRun(ownership.runId, { output: null, writerFence: ownership.writerFence })
          .then((result) => {
            finished = true;
            return result;
          });
        await delay(100);
        expect(finished).toBe(false);
        await locker.query(
          'UPDATE agent_session_mappings SET released_at=now(),lease_expires_at=NULL WHERE run_id=$1',
          [ownership.runId]
        );
        await locker.query('COMMIT');
        expect(await settlement).toMatchObject({ settled: false, blocked: 'writer-lost' });
        expect((await store.getRun(ownership.runId))?.status).toBe('running');
        expect(await ledger.loadCorrelations(ownership.runId)).toHaveLength(0);
      } finally {
        await locker.query('ROLLBACK');
        locker.release();
        await settlement;
      }
    });

    async function recordedEffects(ownership: Awaited<ReturnType<typeof claimedRun>>) {
      let unknownCall = '';
      for (const outcome of ['succeeded', 'external-unknown'] as const) {
        const callId = newEntityId(),
          attemptId = newEntityId();
        unknownCall = callId;
        expect(
          (
            await ledger.beginDispatch({
              ownership,
              callId,
              attemptId,
              providerOrTool: 'test.effect',
              kind: 'tool',
              intent
            })
          ).state
        ).toBe('new');
        await ledger.recordReceipt(
          {
            runId: ownership.runId,
            callId,
            attemptId,
            providerOrTool: 'test.effect',
            kind: 'tool',
            intent,
            writerFence: ownership.writerFence
          },
          {
            outcome,
            result: { text: outcome },
            ...(outcome === 'external-unknown' ? { reason: 'connection lost after effect' } : {})
          }
        );
      }
      return unknownCall;
    }

    it('never settles a run as success with an unknown receipt: the run fails as unknown_side_effect and the call stays unknown', async () => {
      const ownership = await claimedRun();
      const unknownCall = await recordedEffects(ownership);
      expect(
        await ledger.settleBridgedRun(ownership.runId, {
          output: null,
          writerFence: ownership.writerFence
        })
      ).toEqual({ settled: true, outcome: 'failed' });
      expect(await store.getRun(ownership.runId)).toMatchObject({
        status: 'failed',
        failure: {
          code: 'unknown_side_effect',
          message: expect.stringContaining(
            `unconfirmed external effect: test.effect call ${unknownCall} (connection lost after effect)`
          )
        }
      });
      const unknown = (await ledger.loadCorrelations(ownership.runId)).filter(
        (call) => call.receipt?.outcome === 'external-unknown'
      );
      expect(unknown).toHaveLength(1);
      expect(unknown[0]).toMatchObject({ dispatchState: 'external-unknown' });
      await ledger.releaseWriter(ownership);
    });

    it('refuses to redispatch an unknown call after takeover, then settles the run as unknown_side_effect', async () => {
      const ownership = await claimedRun();
      const unknownCall = await recordedEffects(ownership);
      // The holder died before settlement: the run is still running.
      await ledger.releaseWriter(ownership);
      const claim = await ledger.claimQueuedRun(ownership);
      if (!claim.claimed) throw Error('Takeover failed');
      const next = { ...ownership, writerFence: claim.fence };
      expect(
        (
          await ledger.beginDispatch({
            ownership: next,
            callId: unknownCall,
            attemptId: newEntityId(),
            providerOrTool: 'test.effect',
            kind: 'tool',
            intent
          })
        ).state
      ).toBe('external-unknown');
      expect(
        await ledger.settleBridgedRun(ownership.runId, { output: null, writerFence: claim.fence })
      ).toEqual({ settled: true, outcome: 'failed' });
      expect(await store.getRun(ownership.runId)).toMatchObject({
        status: 'failed',
        failure: { code: 'unknown_side_effect' }
      });
      expect(await ledger.loadCorrelations(ownership.runId)).toHaveLength(3); // Two effects and one settlement receipt.
      await ledger.releaseWriter(next);
    });

    it('observes cancellation by exact holder, retains late receipts and replays without a new dispatch', async () => {
      const ownership = await claimedRun();
      expect(await ledger.isRunCancellationRequested(ownership)).toBe(false);
      const callId = newEntityId(),
        attemptId = newEntityId();
      expect(
        (
          await ledger.beginDispatch({
            ownership,
            callId,
            attemptId,
            providerOrTool: 'test.effect',
            kind: 'tool',
            intent
          })
        ).state
      ).toBe('new');
      expect((await store.cancelRun(ownership.runId, new Date())).outcome).toBe('canceled');
      expect(await ledger.isRunCancellationRequested(ownership)).toBe(true);
      expect(
        await ledger.isRunCancellationRequested({ ...ownership, writerFence: newEntityId() })
      ).toBe(false);
      expect(await ledger.renewWriter(ownership)).toBe(true);
      await ledger.recordReceipt(
        {
          runId: ownership.runId,
          callId,
          attemptId,
          providerOrTool: 'test.effect',
          kind: 'tool',
          intent,
          writerFence: ownership.writerFence
        },
        { outcome: 'succeeded', result: { text: 'effect completed before abort' } }
      );
      for (let replay = 0; replay < 3; replay++)
        expect(
          (
            await ledger.beginDispatch({
              ownership,
              callId,
              attemptId: newEntityId(),
              providerOrTool: 'test.effect',
              kind: 'tool',
              intent
            })
          ).state
        ).toBe('completed');
      expect(
        (
          await ledger.beginDispatch({
            ownership,
            callId: newEntityId(),
            attemptId: newEntityId(),
            providerOrTool: 'test.effect',
            kind: 'tool',
            intent
          })
        ).state
      ).toBe('refused');
      expect(await ledger.loadCorrelations(ownership.runId)).toHaveLength(1);
      expect((await store.getRun(ownership.runId))?.status).toBe('canceled');
      await ledger.releaseWriter(ownership);
      expect(await ledger.isRunCancellationRequested(ownership)).toBe(false);
      expect(await ledger.claimQueuedRun(ownership)).toMatchObject({
        claimed: false,
        reason: 'terminal'
      });
    });
  }
);
