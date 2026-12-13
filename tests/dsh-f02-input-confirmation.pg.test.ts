import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
/**
 * P05 input confirmation S01–S03 on the REAL PostgreSQL ledger (migration
 * 0153 + PgRunLedgerPort). WRITTEN, NOT RUN — the unified verification phase
 * (§28.10) executes these against `.local/test-database.yaml` (skips
 * silently without it, the repo convention for *.pg.test.ts).
 *
 * What this proves, at the durable rows rather than in-process maps:
 * - S01 — acceptRunInput commits the agent_session_events row, the
 *   event_count/revision cursor bump, and the input's acceptance receipt
 *   (session_event_seq/accepted_at) in ONE transaction; a retried accept of
 *   the same inputId re-derives the stored verdict with exactly one event.
 * - S02 — recordRunInput assigns monotonic input_seq under the run row lock
 *   and compares same-inputId replays: identical returns the original row,
 *   divergent role/content refuses; the (run_id, input_seq) unique key is
 *   the hard backstop. Legacy delivered_at reads through processedAt.
 * - S03 — accept/acknowledge under a taken-over or expired fence throw
 *   LateWriteError and persist NOTHING; cross-tenant acceptance refuses
 *   with the mapping tenant; a stale expected count refuses with the fresh
 *   stored count.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { AcceptRunInputRefusalError, LateWriteError, RunInputConflictError } from '@keeco/harness';
import type { SessionClaimInput } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';

const configPath = resolve('.local/test-database.yaml');
const schema = `f02input_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

const OWNERSHIP: Omit<SessionClaimInput, 'runId' | 'runtimeSessionId'> = {
  tenantId: 'tenant-f02i',
  conversationId: 'conv-f02i',
  publicationId: 'sha256:' + 'b'.repeat(64),
  generationId: 'gen-f02i',
  createdAt: new Date().toISOString()
};

/** A minimal valid user/message envelope carrying the durable inputId. */
const userEvent = (seq: number, inputId: string, text: string): SessionEvent =>
  ({
    type: 'user/message',
    seq,
    time: Date.now(),
    data: {
      id: `msg-${inputId}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', inputId }
    },
    surfaceOp: 'append'
  }) as unknown as SessionEvent;

describe.skipIf(!existsSync(configPath))('P05 input confirmation (PostgreSQL)', () => {
  let pool: Pool;
  let ledger: PgRunLedgerPort;

  beforeAll(async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrateTestSchema(pool, schema);
    ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
  });

  afterAll(async () => {
    await dropTestSchema(pool, schema).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  beforeEach(async () => {
    await pool.query(
      // This pool uses only this suite's freshly migrated temporary schema.
      // Include dependent rows added by later migrations when resetting it.
      `TRUNCATE workflow_runtime_waits, workflow_effect_resolutions, agent_executions, agent_execution_plugin_pins, agent_runs, agent_tasks,
       agent_calls, agent_attempts, agent_checkpoints, agent_run_events, agent_outbox,
       agent_session_mappings, agent_call_correlations, agent_run_inputs, agent_import_records,
       agent_session_logs, agent_session_events, agent_working_checkpoints CASCADE`
    );
  });

  /** Seed a pending run, claim it (mapping + fence), and store its log row. */
  async function claimedSession(
    runId: string,
    runtimeSessionId: string
  ): Promise<{ readonly fence: string }> {
    await pool.query(
      `INSERT INTO agent_runs
         (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
          status, input, budget, usage, lease_generation, barrier, driver_state,
          created_at, updated_at)
       VALUES ($1, 'tenant-f02i', 'ws-f02i', 'f02i-test', $1, $1, 'pending',
               '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, '{}'::jsonb, '{}'::jsonb,
               now(), now())`,
      [runId]
    );
    const claim = await ledger.claimQueuedRun({ ...OWNERSHIP, runId, runtimeSessionId });
    if (!claim.claimed) throw new Error(`claim refused: ${claim.reason}`);
    await pool.query(
      `INSERT INTO agent_session_logs
         (runtime_session_id, tenant_id, run_id, publication_id, writer_fence, header,
          inherited_event_count, event_count, revision)
       VALUES ($1, 'tenant-f02i', $2, $3, $4, '{}'::jsonb, 0, 0, 0)`,
      [runtimeSessionId, runId, OWNERSHIP.publicationId, claim.fence]
    );
    return { fence: claim.fence };
  }

  it('S01: accept commits event + cursor + receipt together; retry derives the same verdict', async () => {
    const { fence } = await claimedSession('run-s01', 'sess-s01');
    await ledger.recordRunInput({ runId: 'run-s01', inputId: 'in-1', content: 'hello' });
    const accepted = await ledger.acceptRunInput({
      runId: 'run-s01',
      runtimeSessionId: 'sess-s01',
      inputId: 'in-1',
      tenantId: 'tenant-f02i',
      writerFence: fence,
      expectedSessionEventCount: 0,
      event: userEvent(0, 'in-1', 'hello')
    });
    expect(accepted).toEqual({
      inputSeq: 1,
      sessionEventSeq: 0,
      replay: false,
      nextSessionEventCount: 1
    });
    // The retried accept carries the caller's stale cached count: the stored
    // receipt re-derives the verdict instead of appending a second event.
    const retried = await ledger.acceptRunInput({
      runId: 'run-s01',
      runtimeSessionId: 'sess-s01',
      inputId: 'in-1',
      tenantId: 'tenant-f02i',
      writerFence: fence,
      expectedSessionEventCount: 0,
      event: userEvent(0, 'in-1', 'hello')
    });
    expect(retried.replay).toBe(true);
    expect(retried.nextSessionEventCount).toBe(1);
    const events = await pool.query<{ seq: number }>(
      'SELECT seq FROM agent_session_events WHERE runtime_session_id = $1',
      ['sess-s01']
    );
    expect(events.rows.map((row) => row.seq)).toEqual([0]);
    const log = await pool.query<{ event_count: number; revision: string }>(
      'SELECT event_count, revision FROM agent_session_logs WHERE runtime_session_id = $1',
      ['sess-s01']
    );
    expect(Number(log.rows[0]!.event_count)).toBe(1);
    expect(Number(log.rows[0]!.revision)).toBe(1);
    const row = await pool.query<{ session_event_seq: number | null }>(
      'SELECT session_event_seq FROM agent_run_inputs WHERE run_id = $1 AND input_id = $2',
      ['run-s01', 'in-1']
    );
    expect(row.rows[0]!.session_event_seq).toBe(0);
  });

  it.each(['completed', 'blocked'] as const)(
    'acknowledges only proven input processing after a %s turn',
    async (ending) => {
      const runId = 'run-processing';
      const runtimeSessionId = 'session-processing';
      const { fence } = await claimedSession(runId, runtimeSessionId);
      await ledger.recordRunInput({ runId, inputId: 'input', content: 'resume original work' });
      const message = userEvent(0, 'input', 'resume original work');
      await ledger.acceptRunInput({
        runId,
        runtimeSessionId,
        inputId: 'input',
        tenantId: OWNERSHIP.tenantId,
        writerFence: fence,
        expectedSessionEventCount: 0,
        event: message
      });
      const history = [
        {
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', start: 0, inserted: [message.data] }
        },
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: ending } } }
      ];
      for (const [index, event] of history.entries())
        await pool.query(
          'INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ($1, $2, $3)',
          [runtimeSessionId, index + 1, { ...event, seq: index + 1, time: Date.now() }]
        );
      await pool.query(
        'UPDATE agent_session_logs SET event_count = 5 WHERE runtime_session_id = $1',
        [runtimeSessionId]
      );
      const acknowledge = () =>
        ledger.acknowledgeInputProcessed({
          runId,
          runtimeSessionId,
          inputId: 'input',
          writerFence: fence
        });
      expect(await acknowledge()).toBe(ending === 'completed');
      expect(await acknowledge()).toBe(false);
      const [input] = await ledger.loadRunInputs(runId);
      expect(input!.sessionEventSeq).toBe(0);
      if (ending === 'completed') expect(input!.processedAt).toEqual(expect.any(String));
      else expect(input!.processedAt).toBeUndefined();
    }
  );

  it.each(['completed', 'blocked', 'forced'] as const)(
    'settles a durable %s finalization without another model reply',
    async (status) => {
      const runId = 'run-final';
      const { fence } = await claimedSession(runId, 'session-final');
      const ownership = (await ledger.resolveRunForSession('session-final'))!;
      const record = {
        runId,
        callId: 'tool:finish',
        attemptId: 'finish-attempt',
        kind: 'tool' as const,
        providerOrTool: 'agent.finish',
        writerFence: fence
      };
      await ledger.beginDispatch({
        ...record,
        ownership,
        intent: {
          arguments: {},
          schemaDigest: 'test-finalization',
          sideEffect: 'none',
          executionPin: { capability: 'agent.finish' }
        }
      });
      await ledger.recordReceipt(record, {
        outcome: 'succeeded',
        result: {
          isError: false,
          concludesTurn: true,
          value: { status: status === 'forced' ? 'completed' : status, summary: '已核验的最终答复' }
        }
      });
      expect(
        await ledger.settleBridgedRun(runId, {
          output: null,
          writerFence: fence,
          ...(status === 'forced' ? { forceFailure: true, failureMessage: 'control failed' } : {})
        })
      ).toEqual({ settled: true, outcome: status === 'completed' ? 'succeeded' : 'failed' });
      const result = (
        await pool.query('SELECT output,failure FROM agent_runs WHERE id=$1', [runId])
      ).rows[0];
      if (status === 'completed') expect(result.output).toBe('已核验的最终答复');
      else
        expect(result.failure.message).toBe(
          status === 'forced' ? 'control failed' : '已核验的最终答复'
        );
    }
  );

  it('S02: same-inputId replays compare; input_seq is monotonic and unique', async () => {
    const first = await ledger.recordRunInput({
      runId: 'run-s02',
      inputId: 'in-1',
      content: 'first'
    });
    expect(first.created).toBe(true);
    expect(first.inputSeq).toBe(1);
    const replay = await ledger.recordRunInput({
      runId: 'run-s02',
      inputId: 'in-1',
      content: 'first'
    });
    expect(replay.created).toBe(false);
    expect(replay.inputSeq).toBe(1);
    expect(replay.content).toBe('first');
    await expect(
      ledger.recordRunInput({ runId: 'run-s02', inputId: 'in-1', content: 'OTHER' })
    ).rejects.toBeInstanceOf(RunInputConflictError);
    const second = await ledger.recordRunInput({
      runId: 'run-s02',
      inputId: 'in-2',
      content: 'second'
    });
    expect(second.inputSeq).toBe(2);
    const inputs = await ledger.loadRunInputs('run-s02');
    expect(inputs.map((input) => input.inputId)).toEqual(['in-1', 'in-2']);
    // Legacy rows: delivery without proof requires reconciliation, never processedAt.
    await pool.query(
      `UPDATE agent_run_inputs SET delivered_at = now()
       WHERE run_id = 'run-s02' AND input_id = 'in-1'`
    );
    const afterLegacy = await ledger.loadRunInputs('run-s02');
    expect(afterLegacy[0]!.processedAt).toBeUndefined();
    expect(afterLegacy[0]!.recoveryRequired).toBe(true);
    expect(afterLegacy[0]!.deliveredAt).toBeDefined();
  });

  it('persists the tool boundary and refuses a replay that changes its delivery semantics', async () => {
    const input = {
      runId: 'run-boundary',
      inputId: 'supplement',
      content: 'additional requirement',
      deliveryBoundary: 'tool' as const
    };
    await ledger.recordRunInput(input);
    const restartedLedger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
    expect(await restartedLedger.loadRunInputs(input.runId)).toMatchObject([
      { inputId: input.inputId, deliveryBoundary: 'tool' }
    ]);
    expect(await restartedLedger.recordRunInput(input)).toMatchObject({
      created: false,
      deliveryBoundary: 'tool'
    });
    await expect(
      restartedLedger.recordRunInput({
        runId: input.runId,
        inputId: input.inputId,
        content: input.content
      })
    ).rejects.toThrow('run_input_delivery_boundary_conflict');
  });

  it.each(['tool', undefined] as const)(
    'only an unconsumed tool-boundary input may settle without another call: %s',
    async (deliveryBoundary) => {
      const { fence } = await claimedSession('run-ending', 'session-ending');
      await ledger.recordRunInput({
        runId: 'run-ending',
        inputId: 'supplement',
        content: 'additional requirement',
        ...(deliveryBoundary ? { deliveryBoundary } : {})
      });
      const result = await ledger.settleBridgedRun('run-ending', {
        output: null,
        writerFence: fence
      });
      if (deliveryBoundary === 'tool') expect(result.settled).toBe(true);
      else expect(result).toMatchObject({ settled: false, blocked: 'input-pending' });
    }
  );

  it('S03: takeover fences accept/acknowledge; nothing half-lands; tenant and stale-count refuse', async () => {
    const { fence: oldFence } = await claimedSession('run-s03', 'sess-s03');
    await ledger.recordRunInput({ runId: 'run-s03', inputId: 'in-1', content: 'hello' });
    await ledger.releaseWriter({
      runId: 'run-s03',
      runtimeSessionId: 'sess-s03',
      writerFence: oldFence
    });
    const takeover = await ledger.claimQueuedRun({
      ...OWNERSHIP,
      runId: 'run-s03',
      runtimeSessionId: 'sess-s03'
    });
    expect(takeover.claimed).toBe(true);
    const newFence = takeover.claimed ? takeover.fence : '';
    await expect(
      ledger.acceptRunInput({
        runId: 'run-s03',
        runtimeSessionId: 'sess-s03',
        inputId: 'in-1',
        tenantId: 'tenant-f02i',
        writerFence: oldFence,
        expectedSessionEventCount: 0,
        event: userEvent(0, 'in-1', 'hello')
      })
    ).rejects.toBeInstanceOf(LateWriteError);
    await expect(
      ledger.acknowledgeInputProcessed({
        runId: 'run-s03',
        runtimeSessionId: 'sess-s03',
        inputId: 'in-1',
        writerFence: oldFence
      })
    ).rejects.toBeInstanceOf(LateWriteError);
    const events = await pool.query<{ seq: number }>(
      'SELECT seq FROM agent_session_events WHERE runtime_session_id = $1',
      ['sess-s03']
    );
    expect(events.rowCount).toBe(0);
    // The new holder accepts and acknowledges.
    await ledger.acceptRunInput({
      runId: 'run-s03',
      runtimeSessionId: 'sess-s03',
      inputId: 'in-1',
      tenantId: 'tenant-f02i',
      writerFence: newFence,
      expectedSessionEventCount: 0,
      event: userEvent(0, 'in-1', 'hello')
    });
    await expect(
      ledger.acknowledgeInputProcessed({
        runId: 'run-s03',
        runtimeSessionId: 'sess-s03',
        inputId: 'in-1',
        writerFence: newFence
      })
    ).resolves.toBe(false); // accept alone is not completion
    // Cross-tenant acceptance refuses with the mapping tenant surfaced.
    await ledger.recordRunInput({ runId: 'run-s03', inputId: 'in-2', content: 'second' });
    const tenantRefusal = await ledger
      .acceptRunInput({
        runId: 'run-s03',
        runtimeSessionId: 'sess-s03',
        inputId: 'in-2',
        tenantId: 'tenant-OTHER',
        writerFence: newFence,
        expectedSessionEventCount: 1,
        event: userEvent(1, 'in-2', 'second')
      })
      .catch((error: unknown) => error as AcceptRunInputRefusalError);
    expect(tenantRefusal).toBeInstanceOf(AcceptRunInputRefusalError);
    if (!(tenantRefusal instanceof AcceptRunInputRefusalError))
      throw new Error('f02: expected the tenant refusal to carry its detail');
    expect(tenantRefusal.detail.reason).toBe('tenant-mismatch');
    expect(tenantRefusal.detail.mappingTenantId).toBe('tenant-f02i');
    // A stale expected count refuses with the fresh stored count.
    const stale = await ledger
      .acceptRunInput({
        runId: 'run-s03',
        runtimeSessionId: 'sess-s03',
        inputId: 'in-2',
        tenantId: 'tenant-f02i',
        writerFence: newFence,
        expectedSessionEventCount: 0,
        event: userEvent(0, 'in-2', 'second')
      })
      .catch((error: unknown) => error as AcceptRunInputRefusalError);
    expect(stale).toBeInstanceOf(AcceptRunInputRefusalError);
    if (!(stale instanceof AcceptRunInputRefusalError))
      throw new Error('f02: expected the stale-seq refusal to carry its detail');
    expect(stale.detail.reason).toBe('session-seq-stale');
    expect(stale.detail.actualEventCount).toBe(1);
  });
});
