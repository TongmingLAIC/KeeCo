/**
 * F02: cross-process run-claim exclusivity on the REAL PostgreSQL
 * ledger. WRITTEN, NOT RUN — the unified verification phase executes
 * these against `.local/test-database.yaml` (skips silently without it, the
 * repo convention for *.pg.test.ts).
 *
 * What this proves, at the durable rows rather than in-process maps:
 * - F02.2 — the legacy loop's SQL exclusion: claimDispatch, listActiveRunIds
 *   and recoverExpired never see a run sealed `execution_kind = 'harness'` or a
 *   run with an agent_session_mappings row (live OR released).
 * - F02.1 — PgRunLedgerPort.claimQueuedRun's one-transaction semantics: the
 *   legal pending → running transition with its `run.started` event, the five
 *   typed refusals, the writer-conflict ROLLBACK leaving the run untouched,
 *   the takeover demoting the dead holder's in-flight intents to
 *   external-unknown, and settleBridgedRun blocking on exactly that state.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities,
  type ModelClient
} from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { sealModelDispatchInput, nativeModelBoundary } from '@keeco/harness';
import { fixtureUserEvent } from './fixtures/dsh-run-path/helpers.js';
import { checkStreamedReadTakeover } from './helpers/streamed-read-takeover.js';
import { withNativeReferences } from './fixtures/native-reference-revision.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const schema = `f02claim_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

const _T0 = new Date('2026-09-28T00:00:00Z');
const CLAIM_INPUT = {
  tenantId: 'tenant-f02',
  conversationId: 'conv-f02',
  publicationId: 'sha256:' + 'a'.repeat(64),
  generationId: 'gen-f02',
  createdAt: new Date().toISOString()
};

/** A minimal service over the PG store (legacy or dsh-sealing). */
function makeService(
  store: PgRunStore,
  defaultExecutionKind?: (info: {
    binding: import('@keeco/agent-runtime').ExecutionBinding | null;
  }) => 'harness' | 'legacy'
): AgentRunService {
  return new AgentRunService({
    store,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'f02-reply', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'f02-test',
    scope: { tenantId: 'tenant-f02', workspaceId: 'ws-f02' },
    workerId: 'w-f02',
    leaseTtlMs: 60_000,
    ...(defaultExecutionKind ? { defaultExecutionKind } : {})
  });
}

/** A never-settling model client — keeps one attempt durably in-flight. */
const hangingClient: ModelClient = {
  id: 'f02-hang',
  generate: () => new Promise<never>(() => {})
};

describe.skipIf(!existsSync(configPath))('F02 run-claim exclusivity (PostgreSQL)', () => {
  let pool: Pool;
  let store: PgRunStore;
  let ledger: PgRunLedgerPort;

  beforeAll(async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrateTestSchema(pool, schema);
    store = new PgRunStore(pool);
    ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
  });

  afterAll(async () => {
    await dropTestSchema(pool, schema).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  beforeEach(async () => {
    // This pool owns a fresh per-suite schema; include new derived FK tables.
    await pool.query(
      `TRUNCATE workflow_runtime_waits, workflow_effect_resolutions, agent_executions, agent_execution_plugin_pins, agent_runs, agent_tasks,
       agent_calls, agent_attempts, agent_checkpoints, agent_run_events, agent_outbox,
       agent_session_mappings, agent_call_correlations, agent_run_inputs, agent_import_records,
       agent_working_checkpoints, agent_session_events, agent_session_logs CASCADE`
    );
  });

  it('F02.1: a dsh-sealed submission stays pending — the seal is durable and skips initializeRun', async () => {
    const service = makeService(store, () => 'harness');
    const submitted = await service.submit({ prompt: 'f02 sealed', idempotencyKey: 'f02-seal' });
    if (submitted.outcome !== 'created') throw new Error('f02: submit failed');
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('pending');
    expect(run?.executionKind).toBe('harness');
    const events = await pool.query<{ type: string }>(
      'SELECT type FROM agent_run_events WHERE run_id = $1',
      [run!.id]
    );
    expect(events.rows.map((row) => row.type)).not.toContain('run.started');
    // The legacy twin transitions immediately (initializeRun parity).
    const legacyService = makeService(store, () => 'legacy');
    const legacySubmitted = await legacyService.submit({
      prompt: 'f02 legacy',
      idempotencyKey: 'f02-legacy'
    });
    if (legacySubmitted.outcome !== 'created') throw new Error('f02: legacy submit failed');
    const legacyRun = await store.getRun(legacySubmitted.run.id);
    expect(legacyRun?.status).toBe('running');
    expect(legacyRun?.executionKind).toBe('legacy');
  });

  it('F02.2: claimDispatch serves the unmapped legacy run and never the mapped or dsh-sealed one', async () => {
    const legacyService = makeService(store, () => 'legacy');
    const dshService = makeService(store, () => 'harness');
    const plain = await legacyService.submit({ prompt: 'plain', idempotencyKey: 'f02-plain' });
    const sealed = await dshService.submit({ prompt: 'sealed', idempotencyKey: 'f02-sealed' });
    const bridged = await legacyService.submit({
      prompt: 'bridged',
      idempotencyKey: 'f02-bridged'
    });
    if (
      plain.outcome !== 'created' ||
      sealed.outcome !== 'created' ||
      bridged.outcome !== 'created'
    )
      throw new Error('f02: submissions failed');
    // The bridged twin started legacy (running + outbox) and was later mapped:
    // the durable mapping row alone must retire it from the old loop, even
    // RELEASED — a bridged run never falls back.
    await pool.query(
      `INSERT INTO agent_session_mappings
         (tenant_id, conversation_id, run_id, runtime_session_id, publication_id, generation_id,
          writer_fence, created_at, updated_at, released_at)
       VALUES ('tenant-f02', 'conv-f02', $1, 'sess-f02-bridged', $2, 'gen-f02', 'fence:released', now(), now(), now())`,
      [bridged.run.id, CLAIM_INPUT.publicationId]
    );
    const claimed = await store.claimDispatch({
      workerId: 'w-f02',
      leaseTtlMs: 60_000,
      now: new Date()
    });
    // Exactly the unmapped legacy run is claimable.
    expect(claimed?.run.id).toBe(plain.run.id);
    const again = await store.claimDispatch({
      workerId: 'w-f02',
      leaseTtlMs: 60_000,
      now: new Date()
    });
    expect(again).toBeNull();
    // listActiveRunIds excludes both the sealed and the mapped run.
    const active = await store.listActiveRunIds(50);
    expect(active).toContain(plain.run.id);
    expect(active).not.toContain(sealed.run.id);
    expect(active).not.toContain(bridged.run.id);
  });

  it('F02.2: recoverExpired reclaims an expired legacy lease and never a mapped run', async () => {
    // Two runs whose model calls never settle, so both attempts sit durably
    // in-flight on expiring leases — the mapped one must never be recovered
    // by the legacy loop, the unmapped control must be.
    const hangStore = new PgRunStore(pool);
    const makeHangService = () =>
      new AgentRunService({
        store: new PgRunStore(pool),
        targets: [new LocalTrustedTarget(hangingClient, builtinTestCapabilities())],
        authority: 'f02-test',
        scope: { tenantId: 'tenant-f02', workspaceId: 'ws-f02' },
        workerId: 'w-f02',
        leaseTtlMs: 60_000
      });
    const hangService = makeHangService();
    const controlService = makeHangService();
    const submitted = await hangService.submit({ prompt: 'hang', idempotencyKey: 'f02-hang' });
    if (submitted.outcome !== 'created') throw new Error('f02: hang submit failed');
    const controlSubmitted = await controlService.submit({
      prompt: 'ctl',
      idempotencyKey: 'f02-ctl-run'
    });
    if (controlSubmitted.outcome !== 'created') throw new Error('f02: control submit failed');
    // The dispatch passes run in the background: their model calls never
    // settle (that is the point), so the attempt rows are polled for.
    void hangService.dispatchAll();
    void controlService.dispatchAll();
    for (const runId of [submitted.run.id, controlSubmitted.run.id]) {
      for (let i = 0; i < 200; i++) {
        const attempt = await pool.query<{ count: string }>(
          'SELECT count(*) AS count FROM agent_attempts WHERE run_id = $1',
          [runId]
        );
        if (Number(attempt.rows[0]?.count) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    // Both attempts now sit on expired leases.
    await pool.query(`UPDATE agent_attempts SET lease_expires_at = now() - interval '1 hour'`);
    // The mapped run's expired attempt is NOT recoverable by the legacy loop.
    await pool.query(
      `INSERT INTO agent_session_mappings
         (tenant_id, conversation_id, run_id, runtime_session_id, publication_id, generation_id,
          writer_fence, created_at, updated_at)
       VALUES ('tenant-f02', 'conv-f02', $1, 'sess-f02-hang', $2, 'gen-f02', 'fence:live', now(), now())`,
      [submitted.run.id, CLAIM_INPUT.publicationId]
    );
    const recovered = await hangStore.recoverExpired({ now: new Date(), limit: 50 });
    const recoveredIds = recovered.map((action) => action.runId);
    expect(recoveredIds).toContain(controlSubmitted.run.id);
    expect(recoveredIds).not.toContain(submitted.run.id);
  });

  it('F02.1: claimQueuedRun transitions pending → running with the run.started event, exactly once', async () => {
    const dshService = makeService(store, () => 'harness');
    const submitted = await dshService.submit({ prompt: 'claim', idempotencyKey: 'f02-claim' });
    if (submitted.outcome !== 'created') throw new Error('f02: claim submit failed');
    const claim = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: submitted.run.id, runtimeSessionId: 'sess-f02-claim' },
      { leaseMs: 30_000 }
    );
    expect(claim).toMatchObject({ claimed: true, transitioned: true });
    if (!claim.claimed) throw new Error('unreachable');
    expect(claim.fence).toMatch(/^fence:/);
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('running');
    const events = await pool.query<{ type: string }>(
      'SELECT type FROM agent_run_events WHERE run_id = $1 ORDER BY event_seq',
      [submitted.run.id]
    );
    expect(events.rows.map((row) => row.type)).toContain('run.started');
    // A second claim while the lease is live refuses on the fence, and the
    // run row is untouched (the writer-conflict ROLLBACK).
    const second = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: submitted.run.id, runtimeSessionId: 'sess-f02-claim' },
      { leaseMs: 30_000 }
    );
    expect(second).toMatchObject({ claimed: false, reason: 'writer-conflict' });
    if (!second.claimed) expect(second.currentFence).toBe(claim.fence);
    const afterSecond = await store.getRun(submitted.run.id);
    expect(afterSecond?.status).toBe('running');
    const eventsAfter = await pool.query<{ count: string }>(
      'SELECT count(*) AS count FROM agent_run_events WHERE run_id = $1 AND type = $2',
      [submitted.run.id, 'run.started']
    );
    expect(Number(eventsAfter.rows[0]?.count)).toBe(1);
  });

  it('F02.1: the five typed refusals decide on durable facts', async () => {
    await expect(
      ledger.claimQueuedRun({ ...CLAIM_INPUT, runId: 'run-missing', runtimeSessionId: 's' })
    ).resolves.toMatchObject({ claimed: false, reason: 'not-found' });
    const dshService = makeService(store, () => 'harness');
    const terminal = await dshService.submit({ prompt: 't', idempotencyKey: 'f02-terminal' });
    if (terminal.outcome !== 'created') throw new Error('f02: terminal submit failed');
    await pool.query(`UPDATE agent_runs SET status = 'failed' WHERE id = $1`, [terminal.run.id]);
    await expect(
      ledger.claimQueuedRun({ ...CLAIM_INPUT, runId: terminal.run.id, runtimeSessionId: 's-t' })
    ).resolves.toMatchObject({ claimed: false, reason: 'terminal' });
    const sealedOther = await dshService.submit({ prompt: 's', idempotencyKey: 'f02-sealother' });
    if (sealedOther.outcome !== 'created') throw new Error('f02: seal submit failed');
    // The seal needs a real publication row (0131 FK on
    // agent_runs.composition_publication_id); seeded the same way
    // p08-publication-roles-diagnostics seeds its synthetic publications.
    const otherPublication = 'sha256:' + 'b'.repeat(64);
    await pool.query(
      `INSERT INTO plugin_composition_publications (publication_id, profile)
       VALUES ($1::text, jsonb_build_object('publicationId', $1::text))`,
      [otherPublication]
    );
    await pool.query(`UPDATE agent_runs SET composition_publication_id = $2 WHERE id = $1`, [
      sealedOther.run.id,
      otherPublication
    ]);
    await expect(
      ledger.claimQueuedRun({ ...CLAIM_INPUT, runId: sealedOther.run.id, runtimeSessionId: 's-s' })
    ).resolves.toMatchObject({
      claimed: false,
      reason: 'wrong-publication',
      sealedPublicationId: 'sha256:' + 'b'.repeat(64)
    });
    // A mapping-less advancing run belongs to the legacy loop (I-12).
    const advancing = await dshService.submit({ prompt: 'a', idempotencyKey: 'f02-advancing' });
    if (advancing.outcome !== 'created') throw new Error('f02: advancing submit failed');
    await pool.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [advancing.run.id]);
    await expect(
      ledger.claimQueuedRun({ ...CLAIM_INPUT, runId: advancing.run.id, runtimeSessionId: 's-a' })
    ).resolves.toMatchObject({ claimed: false, reason: 'already-advancing' });
    // A live foreign mapping refuses the claim AND leaves a pending run
    // pending — the transition never half-commits.
    const liveFence = await dshService.submit({ prompt: 'l', idempotencyKey: 'f02-live-fence' });
    if (liveFence.outcome !== 'created') throw new Error('f02: live submit failed');
    const foreign = await ledger.claimWriter({
      ...CLAIM_INPUT,
      runId: liveFence.run.id,
      runtimeSessionId: 's-live'
    });
    expect(foreign.claimed).toBe(true);
    await expect(
      ledger.claimQueuedRun({ ...CLAIM_INPUT, runId: liveFence.run.id, runtimeSessionId: 's-live' })
    ).resolves.toMatchObject({
      claimed: false,
      reason: 'writer-conflict',
      currentFence: foreign.fence
    });
    const stillPending = await store.getRun(liveFence.run.id);
    expect(stillPending?.status).toBe('pending');
  });

  it('F02.6: takeover demotes the dead holder intents to external-unknown and blocks settlement until reconciled', async () => {
    const dshService = makeService(store, () => 'harness');
    const submitted = await dshService.submit({ prompt: 'tk', idempotencyKey: 'f02-takeover' });
    if (submitted.outcome !== 'created') throw new Error('f02: takeover submit failed');
    const sessionId = 'sess-f02-takeover';
    const first = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: submitted.run.id, runtimeSessionId: sessionId },
      { leaseMs: 30_000 }
    );
    if (!first.claimed) throw new Error('f02: first claim failed');
    const ownership = {
      tenantId: CLAIM_INPUT.tenantId,
      conversationId: CLAIM_INPUT.conversationId,
      runId: submitted.run.id,
      runtimeSessionId: sessionId,
      publicationId: CLAIM_INPUT.publicationId,
      generationId: CLAIM_INPUT.generationId,
      writerFence: first.fence,
      createdAt: CLAIM_INPUT.createdAt
    };
    const begin = await ledger.beginDispatch({
      ownership,
      callId: 'call-f02-dead',
      attemptId: 'attempt-f02-dead',
      providerOrTool: 'echo',
      kind: 'model'
    });
    expect(begin.state).toBe('new');
    // The holder dies without settling; the next holder takes over.
    await ledger.releaseWriter({
      runId: submitted.run.id,
      runtimeSessionId: sessionId,
      writerFence: first.fence
    });
    const second = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: submitted.run.id, runtimeSessionId: sessionId },
      { leaseMs: 30_000 }
    );
    expect(second).toMatchObject({ claimed: true, transitioned: false });
    if (!second.claimed) throw new Error('unreachable');
    // The dead holder's unsettled intent is unknowable, not retryable…
    const demoted = await pool.query<{ dispatch_state: string }>(
      'SELECT dispatch_state FROM agent_call_correlations WHERE run_id = $1 AND call_id = $2',
      [submitted.run.id, 'call-f02-dead']
    );
    expect(demoted.rows[0]?.dispatch_state).toBe('external-unknown');
    // …and settlement blocks on exactly that until it is reconciled.
    await expect(
      ledger.settleBridgedRun(submitted.run.id, {
        output: null,
        failureCode: 'bridge_settled_failed',
        writerFence: second.fence
      })
    ).resolves.toMatchObject({ settled: false, blocked: 'external-unknown' });
    // The old fence cannot settle either — the hold is gone.
    await expect(
      ledger.settleBridgedRun(submitted.run.id, {
        output: null,
        failureCode: 'bridge_settled_failed',
        writerFence: first.fence
      })
    ).resolves.toMatchObject({ settled: false, blocked: 'writer-lost' });
  });

  it('persists and revalidates native model input across ledger instances without exposing it as a tool intent', async () => {
    const api = makeService(store, () => 'harness');
    const submitted = await api.submit({
      prompt: 'input proof',
      idempotencyKey: 'native-input-proof'
    });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const claimInput = {
      ...CLAIM_INPUT,
      runId: submitted.run.id,
      runtimeSessionId: 'native-input-proof'
    };
    const claim = await ledger.claimQueuedRun(claimInput);
    if (!claim.claimed) throw new Error('claim failed');
    const ownership = { ...claimInput, writerFence: claim.fence };
    const modelInput = sealModelDispatchInput({
      provider: 'echo',
      model: 'fixture',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'full original' }] }],
      tools: [{ name: 'inspect', parameters: { type: 'object', required: ['id'] } }],
      contextEvidence: [
        { kind: 'keeco.references', value: { version: 'v1', content: 'complete evidence' } }
      ]
    });
    const input = {
      ownership,
      callId: 'same-native-call',
      attemptId: 'native-attempt',
      providerOrTool: 'echo',
      kind: 'model' as const,
      modelInput
    };
    expect(await ledger.beginDispatch(input)).toMatchObject({ state: 'new' });
    await ledger.recordReceipt(
      {
        runId: ownership.runId,
        callId: input.callId,
        attemptId: input.attemptId,
        providerOrTool: 'echo',
        kind: 'model',
        writerFence: claim.fence
      },
      { outcome: 'succeeded', result: { text: 'recorded' } }
    );
    const restored = new PgRunLedgerPort(pool);
    const rows = await restored.loadCorrelations(ownership.runId);
    expect(rows[0]?.modelInput).toEqual(modelInput);
    expect(rows[0]).not.toHaveProperty('intent');
    expect(await restored.beginDispatch({ ...input, attemptId: 'replay' })).toMatchObject({
      state: 'completed',
      receipt: { result: { text: 'recorded' } }
    });
    const changed = sealModelDispatchInput({
      ...modelInput.request,
      system: 'different instruction'
    });
    expect(await restored.beginDispatch({ ...input, modelInput: changed })).toEqual({
      state: 'refused',
      reason: 'dispatch_identity_conflict'
    });
    const { modelInput: _proof, ...oldCaller } = input;
    expect(await restored.beginDispatch(oldCaller)).toEqual({
      state: 'refused',
      reason: 'dispatch_identity_conflict'
    });
    expect((await store.getRun(ownership.runId))?.usage.callsCreated).toBe(1);

    // Old rows have no proof of roles/schema/source identity; no inferred equality.
    await pool.query('UPDATE agent_call_correlations SET intent=NULL WHERE run_id=$1', [
      ownership.runId
    ]);
    expect(await restored.beginDispatch(input)).toEqual({
      state: 'refused',
      reason: 'dispatch_identity_conflict'
    });
    expect(
      await restored.beginDispatch({
        ...input,
        callId: 'forged-input',
        modelInput: { ...modelInput, requestDigest: 'sha256:forged' }
      })
    ).toEqual({ state: 'refused', reason: 'dispatch_model_input_invalid' });
    expect(await restored.loadCorrelations(ownership.runId)).toHaveLength(1);
    await api.quiesce();
  });

  it.each([
    'prepared',
    'reclaimed',
    'entered',
    'budget',
    'canceled',
    'expired',
    'unknown-tool',
    'unaccepted',
    'omitted-input',
    'forged-input',
    'changed-history',
    'stale-digest'
  ] as const)('atomically continues a prepared model with %s new-input proof', async (phase) => {
    const api = makeService(store, () => 'harness');
    const submitted = await api.submit({
      prompt: 'original goal',
      idempotencyKey: `continue-${phase}`,
      budget: { maxCalls: phase === 'budget' ? 1 : 5, maxAttemptsPerCall: 2, runDeadlineMs: 60000 }
    });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const claimInput = {
      ...CLAIM_INPUT,
      runId: submitted.run.id,
      runtimeSessionId: `continue-${phase}`
    };
    const first = await ledger.claimQueuedRun(claimInput);
    if (!first.claimed) throw new Error('claim failed');
    const initialOwner = { ...claimInput, writerFence: first.fence };
    let ownership = initialOwner;
    await pool.query(
      `INSERT INTO agent_session_logs(runtime_session_id,tenant_id,run_id,publication_id,writer_fence,header)
       VALUES($1,$2,$3,$4,$5,'{}')`,
      [
        claimInput.runtimeSessionId,
        claimInput.tenantId,
        claimInput.runId,
        claimInput.publicationId,
        first.fence
      ]
    );
    const original = fixtureUserEvent(0, 'original', 'original goal');
    const correction = fixtureUserEvent(1, 'correction', 'Only draft; do not publish');
    const accept = async (event: typeof original, inputId: string, content: string) => {
      await ledger.recordRunInput({ runId: ownership.runId, inputId, content });
      await ledger.acceptRunInput({
        ...ownership,
        inputId,
        expectedSessionEventCount: Number(event.seq),
        event
      });
    };
    await accept(original, 'original', 'original goal');
    const previous = sealModelDispatchInput({
      provider: 'echo',
      model: 'fixture',
      sessionId: ownership.runtimeSessionId,
      boundary: nativeModelBoundary([original]),
      messages: [original.data]
    });
    const oldCallId = `dsh:${ownership.runtimeSessionId}:boundary:0`;
    const oldBegin = {
      ownership,
      callId: oldCallId,
      attemptId: 'old-attempt',
      providerOrTool: 'echo',
      kind: 'model' as const,
      deferModelEntry: true,
      modelInput: previous
    };
    expect((await ledger.beginDispatch(oldBegin)).state).toBe('new');
    if (phase === 'entered')
      expect(
        await ledger.enterModelDispatch({
          ownership,
          callId: oldCallId,
          attemptId: 'old-attempt',
          requestDigest: previous.requestDigest
        })
      ).toBe(true);
    if (phase === 'unknown-tool')
      expect(
        (
          await ledger.beginDispatch({
            ownership,
            callId: 'unknown-tool',
            attemptId: 'tool-attempt',
            providerOrTool: 'external-write',
            kind: 'tool'
          })
        ).state
      ).toBe('new');
    if (phase === 'reclaimed') {
      await ledger.releaseWriter(ownership);
      const second = await ledger.claimQueuedRun(claimInput);
      if (!second.claimed) throw new Error('reclaim failed');
      ownership = { ...claimInput, writerFence: second.fence };
    }
    if (phase !== 'unaccepted')
      await accept(correction, 'correction', 'Only draft; do not publish');
    else
      await ledger.recordRunInput({
        runId: ownership.runId,
        inputId: 'correction',
        content: 'Only draft; do not publish'
      });
    if (phase === 'omitted-input')
      await accept(
        fixtureUserEvent(2, 'last-correction', 'Also preserve all sources'),
        'last-correction',
        'Also preserve all sources'
      );
    if (phase === 'canceled') await api.cancel(submitted.run.id);
    if (phase === 'expired')
      await pool.query("UPDATE agent_runs SET created_at=now()-interval '2 hours' WHERE id=$1", [
        ownership.runId
      ]);
    const next = sealModelDispatchInput({
      ...previous.request,
      boundary: nativeModelBoundary([correction]),
      messages: [
        phase === 'changed-history' ? { ...original.data, content: [] } : original.data,
        phase === 'forged-input' ? { ...correction.data, content: [] } : correction.data
      ]
    });
    const nextCallId = `dsh:${ownership.runtimeSessionId}:boundary:1`;
    const nextBegin = {
      ...oldBegin,
      ownership,
      callId: nextCallId,
      attemptId: 'new-attempt',
      modelInput: next,
      continuedFrom: {
        callId: oldCallId,
        requestDigest:
          phase === 'stale-digest' ? `sha256:${'0'.repeat(64)}` : previous.requestDigest,
        inputIds: ['correction']
      }
    };
    const outcomes = await Promise.all([
      ledger.beginDispatch(nextBegin),
      new PgRunLedgerPort(pool).beginDispatch(nextBegin)
    ]);
    const success = phase === 'prepared' || phase === 'reclaimed';
    expect(outcomes.filter((result) => result.state === 'new')).toHaveLength(success ? 1 : 0);
    const calls = await ledger.loadCorrelations(ownership.runId);
    const old = calls.find((call) => call.callId === oldCallId)!;
    expect(old.modelInput!.request).toEqual(previous.request);
    expect(old.receipt).toBeUndefined();
    expect(old.receiptRecordedAt).toBeUndefined();
    expect(old.dispatchState).toBe(success ? 'superseded' : 'in-flight');
    expect(old.modelInput!.entry!.supersededBy).toBe(success ? nextCallId : undefined);
    expect(calls.some((call) => call.callId === nextCallId)).toBe(success);
    const run = await store.getRun(ownership.runId);
    expect(run?.usage.callsCreated).toBe(success || phase === 'unknown-tool' ? 2 : 1);
    expect(run?.usage.attemptsCreated).toBe(success || phase === 'unknown-tool' ? 2 : 1);
    if (phase === 'entered') {
      await checkStreamedReadTakeover(ledger, ownership, {
        modelCallId: oldCallId,
        requestDigest: previous.requestDigest
      });
    }
    if (!success) return;
    const successor = calls.find((call) => call.callId === nextCallId)!;
    expect(successor.modelInput!.entry!.continuedFrom).toEqual(nextBegin.continuedFrom);
    expect(await ledger.beginDispatch({ ...oldBegin, ownership })).toEqual({
      state: 'refused',
      reason: 'native_model_superseded'
    });
    expect(
      await ledger.enterModelDispatch({
        ownership,
        callId: oldCallId,
        attemptId: 'old-attempt',
        requestDigest: previous.requestDigest
      })
    ).toBe(false);
    await expect(
      ledger.recordReceipt({ ...old, writerFence: ownership.writerFence }, { outcome: 'succeeded' })
    ).rejects.toThrow();
    expect(
      (
        await ledger.settleBridgedRun(ownership.runId, {
          output: null,
          writerFence: ownership.writerFence
        })
      ).settled
    ).toBe(false);
    expect(
      await ledger.enterModelDispatch({
        ownership,
        callId: nextCallId,
        attemptId: 'new-attempt',
        requestDigest: next.requestDigest
      })
    ).toBe(true);
    await ledger.recordReceipt(
      { ...successor, writerFence: ownership.writerFence },
      { outcome: 'succeeded', result: { text: 'Draft prepared' } }
    );
    expect((await ledger.beginDispatch(nextBegin)).state).toBe('completed');
    // New-input admission is not a processing receipt. Settlement still waits
    // for the actual AgentLoop to consume and complete both accepted inputs.
    expect((await ledger.loadRunInputs(ownership.runId)).every((row) => !row.processedAt)).toBe(
      true
    );
    expect(
      (
        await ledger.settleBridgedRun(ownership.runId, {
          output: null,
          writerFence: ownership.writerFence
        })
      ).blocked
    ).toBe('input-pending');
  });

  it.each([
    'update',
    'entered',
    'budget',
    'canceled',
    'expired',
    'same-holder',
    'same-holder-entered',
    'same-holder-canceled',
    'same-holder-expired'
  ] as const)('CAS revises a native reference snapshot with %s authority', async (phase) => {
    const api = makeService(store, () => 'harness');
    const submitted = await api.submit({
      prompt: 'revise input',
      idempotencyKey: `revise-${phase}`,
      budget: {
        maxCalls: phase.startsWith('same-holder') ? 1 : 5,
        maxAttemptsPerCall: phase === 'budget' || phase.startsWith('same-holder') ? 1 : 3,
        runDeadlineMs: 60000
      }
    });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const claimInput = {
      ...CLAIM_INPUT,
      runId: submitted.run.id,
      runtimeSessionId: `revise-${phase}`
    };
    const first = await ledger.claimQueuedRun(claimInput);
    if (!first.claimed) throw new Error('claim failed');
    const oldOwner = { ...claimInput, writerFence: first.fence };
    const event = fixtureUserEvent(0, 'original', 'original goal');
    await pool.query(
      'INSERT INTO agent_session_events(runtime_session_id,seq,event) VALUES($1,0,$2::jsonb)',
      [claimInput.runtimeSessionId, JSON.stringify(event)]
    );
    const original = sealModelDispatchInput(
      withNativeReferences(
        {
          provider: 'echo',
          model: 'fixture',
          sessionId: claimInput.runtimeSessionId,
          boundary: nativeModelBoundary([event]),
          messages: [event.data]
        },
        'original material'
      )
    );
    const callId = `dsh:${claimInput.runtimeSessionId}:boundary:0`;
    const begin = {
      ownership: oldOwner,
      callId,
      attemptId: 'first',
      providerOrTool: 'echo',
      kind: 'model' as const,
      deferModelEntry: true,
      modelInput: original
    };
    expect((await ledger.beginDispatch(begin)).state).toBe('new');
    if (phase === 'entered' || phase === 'same-holder-entered')
      expect(
        await ledger.enterModelDispatch({
          ownership: oldOwner,
          callId,
          attemptId: 'first',
          requestDigest: original.requestDigest
        })
      ).toBe(true);
    if (phase.startsWith('same-holder')) {
      const updated = sealModelDispatchInput(
        withNativeReferences(original.request, 'same-attempt material')
      );
      const revision = {
        ownership: oldOwner,
        callId,
        attemptId: 'first',
        expectedDigest: original.requestDigest,
        sourceId: 'memory',
        modelInput: updated
      };
      expect(
        await ledger.replacePreparedModelInput({ ...revision, attemptId: 'different-attempt' })
      ).toBe(false);
      if (phase === 'same-holder-canceled') await api.cancel(submitted.run.id);
      if (phase === 'same-holder-expired')
        await pool.query(
          "UPDATE agent_runs SET created_at=now()-interval '2 minutes' WHERE id=$1",
          [submitted.run.id]
        );
      if (phase !== 'same-holder') {
        expect(await ledger.replacePreparedModelInput(revision)).toBe(false);
        expect(
          (await ledger.loadCorrelations(submitted.run.id))[0]!.modelInput!.requestDigest
        ).toBe(original.requestDigest);
        return;
      }
      expect(
        (
          await Promise.all([
            ledger.replacePreparedModelInput(revision),
            new PgRunLedgerPort(pool).replacePreparedModelInput(revision)
          ])
        ).sort()
      ).toEqual([false, true]);
      const current = (await ledger.loadCorrelations(submitted.run.id))[0]!;
      expect(current.attemptId).toBe('first');
      expect(current.modelInput!.entry).toMatchObject({
        phase: 'prepared',
        attempts: 1,
        revisions: [{ sourceId: 'memory', input: original }]
      });
      expect((await store.getRun(submitted.run.id))!.usage).toMatchObject({
        callsCreated: 1,
        attemptsCreated: 1
      });
      expect(
        await ledger.enterModelDispatch({
          ownership: oldOwner,
          callId,
          attemptId: 'first',
          requestDigest: original.requestDigest
        })
      ).toBe(false);
      expect(
        await ledger.enterModelDispatch({
          ownership: oldOwner,
          callId,
          attemptId: 'first',
          requestDigest: updated.requestDigest
        })
      ).toBe(true);
      expect(
        await ledger.replacePreparedModelInput({
          ...revision,
          expectedDigest: updated.requestDigest,
          modelInput: sealModelDispatchInput(withNativeReferences(updated.request, 'after entry'))
        })
      ).toBe(false);
      return;
    }
    await ledger.releaseWriter(oldOwner);
    const replacement = new PgRunLedgerPort(pool);
    const second = await replacement.claimQueuedRun(claimInput);
    if (!second.claimed) throw new Error('second claim failed');
    const ownership = { ...claimInput, writerFence: second.fence };
    const updated = sealModelDispatchInput(
      withNativeReferences(original.request, 'updated material')
    );
    const revise = {
      ownership,
      callId,
      expectedDigest: original.requestDigest,
      sourceId: 'memory',
      modelInput: updated
    };
    if (phase === 'canceled') await api.cancel(submitted.run.id);
    if (phase === 'expired')
      await pool.query("UPDATE agent_runs SET created_at=now()-interval '2 minutes' WHERE id=$1", [
        submitted.run.id
      ]);
    if (phase !== 'update') {
      expect(await replacement.replacePreparedModelInput(revise)).toBe(false);
      expect(
        (await replacement.loadCorrelations(submitted.run.id))[0]!.modelInput!.requestDigest
      ).toBe(original.requestDigest);
      return;
    }
    await expect(
      replacement.replacePreparedModelInput({ ...revise, ownership: oldOwner })
    ).rejects.toThrow('late write refused');
    expect(
      await replacement.replacePreparedModelInput({ ...revise, sourceId: 'other-source' })
    ).toBe(false);
    expect(
      await replacement.replacePreparedModelInput({
        ...revise,
        modelInput: sealModelDispatchInput({ ...updated.request, tools: [] })
      })
    ).toBe(false);
    const results = await Promise.all([
      replacement.replacePreparedModelInput(revise),
      new PgRunLedgerPort(pool).replacePreparedModelInput(revise)
    ]);
    expect(results.sort()).toEqual([false, true]);
    const last = sealModelDispatchInput(withNativeReferences(updated.request, 'last material'));
    expect(
      await replacement.replacePreparedModelInput({
        ...revise,
        expectedDigest: updated.requestDigest,
        modelInput: last
      })
    ).toBe(true);
    expect(
      await replacement.replacePreparedModelInput({
        ...revise,
        expectedDigest: last.requestDigest,
        modelInput: sealModelDispatchInput(withNativeReferences(last.request, 'too many revisions'))
      })
    ).toBe(false);
    const row = (await replacement.loadCorrelations(submitted.run.id))[0]!;
    expect(row.modelInput!.entry!.revisions?.map((revision) => revision.input)).toEqual([
      original,
      updated
    ]);
    expect(row.attemptId).toBe('first');
    expect((await store.getRun(submitted.run.id))!.usage).toMatchObject({
      callsCreated: 1,
      attemptsCreated: 1
    });
    expect(
      (
        await replacement.beginDispatch({
          ...begin,
          ownership,
          attemptId: 'recovered',
          modelInput: last
        })
      ).state
    ).toBe('new');
    expect(
      await replacement.enterModelDispatch({
        ownership,
        callId,
        attemptId: 'recovered',
        requestDigest: last.requestDigest
      })
    ).toBe(true);
    expect((await store.getRun(submitted.run.id))!.usage).toMatchObject({
      callsCreated: 1,
      attemptsCreated: 2
    });
  });

  it.each(['prepared', 'entered', 'budget', 'canceled', 'expired'] as const)(
    'recovers a %s native input only with durable unsent proof and remaining attempt budget',
    async (phase) => {
      const api = makeService(store, () => 'harness');
      const submitted = await api.submit({
        prompt: 'recover prepared',
        idempotencyKey: `native-${phase}`,
        budget: {
          maxCalls: 5,
          maxAttemptsPerCall: phase === 'budget' ? 1 : 2,
          runDeadlineMs: 60000
        }
      });
      if (submitted.outcome !== 'created') throw new Error('submission failed');
      const claimInput = {
        ...CLAIM_INPUT,
        runId: submitted.run.id,
        runtimeSessionId: `native-${phase}`
      };
      const first = await ledger.claimQueuedRun(claimInput);
      if (!first.claimed) throw new Error('claim failed');
      const ownership = { ...claimInput, writerFence: first.fence };
      const event = fixtureUserEvent(0, 'original', 'original goal');
      await pool.query(
        'INSERT INTO agent_session_events(runtime_session_id,seq,event) VALUES($1,0,$2::jsonb)',
        [claimInput.runtimeSessionId, JSON.stringify(event)]
      );
      const modelInput = sealModelDispatchInput({
        provider: 'echo',
        model: 'fixture',
        sessionId: claimInput.runtimeSessionId,
        boundary: nativeModelBoundary([event]),
        messages: [event.data],
        contextEvidence: [{ kind: 'keeco.references', value: 'original material' }]
      });
      const callId = `dsh:${claimInput.runtimeSessionId}:boundary:0`;
      const begin = {
        ownership,
        callId,
        attemptId: 'first-attempt',
        providerOrTool: 'echo',
        kind: 'model' as const,
        modelInput,
        deferModelEntry: true
      };
      const forged = sealModelDispatchInput({
        ...modelInput.request,
        boundary: { ...nativeModelBoundary([event])!, messageId: 'forged' }
      });
      expect(await ledger.beginDispatch({ ...begin, modelInput: forged })).toEqual({
        state: 'refused',
        reason: 'native_model_boundary_invalid'
      });
      expect(
        await ledger.beginDispatch({
          ...begin,
          modelInput: {
            ...modelInput,
            entry: {
              version: 'native-model-entry-v1',
              phase: 'prepared',
              attempts: 1,
              priorAttempts: []
            }
          }
        })
      ).toEqual({ state: 'refused', reason: 'dispatch_model_input_invalid' });
      expect(await ledger.beginDispatch(begin)).toMatchObject({ state: 'new' });
      const nextEvent = fixtureUserEvent(1, 'new-input', 'new user message');
      await pool.query(
        'INSERT INTO agent_session_events(runtime_session_id,seq,event) VALUES($1,1,$2::jsonb)',
        [ownership.runtimeSessionId, JSON.stringify(nextEvent)]
      );
      const bypass = sealModelDispatchInput({
        ...modelInput.request,
        boundary: nativeModelBoundary([nextEvent]),
        messages: [nextEvent.data]
      });
      expect(
        await ledger.beginDispatch({
          ...begin,
          callId: `dsh:${ownership.runtimeSessionId}:boundary:1`,
          modelInput: bypass
        })
      ).toEqual({ state: 'refused', reason: 'native_model_prior_unsettled' });
      const entry = {
        ownership,
        callId,
        attemptId: begin.attemptId,
        requestDigest: modelInput.requestDigest
      };
      expect(await ledger.enterModelDispatch({ ...entry, requestDigest: 'changed' })).toBe(false);
      if (phase === 'canceled' || phase === 'expired') {
        if (phase === 'canceled') await api.cancel(ownership.runId);
        else
          await pool.query(
            "UPDATE agent_runs SET created_at=now()-interval '2 minutes' WHERE id=$1",
            [ownership.runId]
          );
        expect(await ledger.enterModelDispatch(entry)).toBe(false);
        expect((await ledger.loadCorrelations(ownership.runId))[0]?.modelInput?.entry?.phase).toBe(
          'prepared'
        );
        await api.quiesce();
        return;
      }
      if (phase === 'entered') {
        expect(
          (
            await Promise.all([
              ledger.enterModelDispatch(entry),
              new PgRunLedgerPort(pool).enterModelDispatch(entry)
            ])
          ).sort()
        ).toEqual([false, true]);
        expect(await ledger.enterModelDispatch(entry)).toBe(false);
      }
      await ledger.releaseWriter({
        runId: ownership.runId,
        runtimeSessionId: ownership.runtimeSessionId,
        writerFence: first.fence
      });
      const restored = new PgRunLedgerPort(pool);
      const next = await restored.claimQueuedRun(claimInput);
      if (!next.claimed) throw new Error('takeover failed');
      const nextOwnership = { ...claimInput, writerFence: next.fence };
      await expect(restored.enterModelDispatch(entry)).rejects.toThrow('late write refused');
      const calls = await restored.loadCorrelations(ownership.runId);
      expect(calls[0]?.modelInput?.entry?.phase).toBe(phase === 'entered' ? 'entered' : 'prepared');
      const resumed = { ...begin, ownership: nextOwnership, attemptId: 'second-attempt' };
      const outcome = await restored.beginDispatch(resumed);
      if (phase === 'prepared') {
        expect(outcome).toMatchObject({ state: 'new', fence: next.fence });
        expect(
          await restored.beginDispatch({ ...resumed, attemptId: 'duplicate-attempt' })
        ).toMatchObject({ state: 'in-flight' });
        expect(await restored.enterModelDispatch({ ...entry, ownership: nextOwnership })).toBe(
          false
        );
        expect(
          await restored.enterModelDispatch({
            ...entry,
            ownership: nextOwnership,
            attemptId: resumed.attemptId
          })
        ).toBe(true);
        expect(
          (await restored.loadCorrelations(ownership.runId))[0]?.modelInput?.entry
        ).toMatchObject({
          phase: 'entered',
          attempts: 2,
          priorAttempts: [{ attemptId: begin.attemptId, writerFence: first.fence }]
        });
        expect((await store.getRun(ownership.runId))?.usage).toMatchObject({
          callsCreated: 1,
          attemptsCreated: 2
        });
      } else {
        expect(outcome).toMatchObject(
          phase === 'entered'
            ? { state: 'external-unknown' }
            : { state: 'refused', reason: 'budget_exhausted' }
        );
        expect((await store.getRun(ownership.runId))?.usage).toMatchObject({
          callsCreated: 1,
          attemptsCreated: 1
        });
      }
      const changed = sealModelDispatchInput({
        ...modelInput.request,
        contextEvidence: [{ kind: 'keeco.references', value: 'changed material' }]
      });
      expect(await restored.beginDispatch({ ...resumed, modelInput: changed })).toEqual({
        state: 'refused',
        reason: 'dispatch_identity_conflict'
      });
      expect(await restored.loadCorrelations(ownership.runId)).toHaveLength(1);
      await api.quiesce();
    }
  );

  it('F02.6: settlement projects the last durable receipt — receipts are success, quiescence alone is failure', async () => {
    const dshService = makeService(store, () => 'harness');
    const submitted = await dshService.submit({ prompt: 'st', idempotencyKey: 'f02-settle' });
    if (submitted.outcome !== 'created') throw new Error('f02: settle submit failed');
    const sessionId = 'sess-f02-settle';
    const claim = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: submitted.run.id, runtimeSessionId: sessionId },
      { leaseMs: 30_000 }
    );
    if (!claim.claimed) throw new Error('f02: settle claim failed');
    // No receipts at all: idle quiescence is NOT success.
    await expect(
      ledger.settleBridgedRun(submitted.run.id, {
        output: null,
        failureCode: 'bridge_settled_failed',
        writerFence: claim.fence
      })
    ).resolves.toMatchObject({ settled: true, outcome: 'failed' });
    const failed = await store.getRun(submitted.run.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.failure?.code).toBe('bridge_settled_failed');
    // The receipt-driven twin: one completed model receipt settles succeeded
    // with the receipt's text as the run output.
    const twin = await dshService.submit({ prompt: 'st2', idempotencyKey: 'f02-settle2' });
    if (twin.outcome !== 'created') throw new Error('f02: twin submit failed');
    const twinClaim = await ledger.claimQueuedRun(
      { ...CLAIM_INPUT, runId: twin.run.id, runtimeSessionId: 'sess-f02-settle2' },
      { leaseMs: 30_000 }
    );
    if (!twinClaim.claimed) throw new Error('f02: twin claim failed');
    await ledger.beginDispatch({
      ownership: {
        tenantId: CLAIM_INPUT.tenantId,
        conversationId: CLAIM_INPUT.conversationId,
        runId: twin.run.id,
        runtimeSessionId: 'sess-f02-settle2',
        publicationId: CLAIM_INPUT.publicationId,
        generationId: CLAIM_INPUT.generationId,
        writerFence: twinClaim.fence,
        createdAt: CLAIM_INPUT.createdAt
      },
      callId: 'call-f02-receipt',
      attemptId: 'attempt-f02-receipt',
      providerOrTool: 'echo',
      kind: 'model'
    });
    await ledger.recordReceipt(
      {
        runId: twin.run.id,
        callId: 'call-f02-receipt',
        attemptId: 'attempt-f02-receipt',
        providerOrTool: 'echo',
        kind: 'model',
        writerFence: twinClaim.fence
      },
      { outcome: 'succeeded', result: { text: 'f02 settled output' } }
    );
    await expect(
      ledger.settleBridgedRun(twin.run.id, {
        output: null,
        failureCode: 'bridge_settled_failed',
        writerFence: twinClaim.fence
      })
    ).resolves.toMatchObject({ settled: true, outcome: 'succeeded' });
    const succeeded = await store.getRun(twin.run.id);
    expect(succeeded?.status).toBe('succeeded');
    expect(succeeded?.output).toBe('f02 settled output');
  });
});
