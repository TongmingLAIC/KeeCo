/** Explicit real-model regression runner. No simulated provider or recorded response path. */
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { newEntityId } from '@keeco/ids';
import { openConnectedCodingModel } from './connected-coding-model.js';
import {
  openLocalHarnessGateway,
  type HarnessQualificationProvider
} from './harness-local-gateway.js';
import type { RealScenario } from './harness-real-worker.js';

const evidence = resolve(process.env.HARNESS_REAL_EVIDENCE ?? '.local/harness-real-model');
const schema = `harnessreal_${randomBytes(12).toString('hex')}`;
const root = await mkdtemp(join(tmpdir(), 'keeco-harness-real-'));
await mkdir(evidence, { recursive: true });
await mkdir(join(root, 'attachments'));
const report: Record<string, unknown> = {
  realModel: true,
  isolated: true,
  passed: false,
  cleaned: false,
  checks: []
};
const checks = report.checks as Record<string, unknown>[];
const workers = new Set<ChildProcess>();
let provider: HarnessQualificationProvider | undefined;
let pool: ReturnType<typeof createPool> | undefined;
type Message = {
  kind: string;
  error?: string;
  settled?: { settled: boolean; outcome: string };
  faultCounts?: Record<string, number>;
  settlementAttempts?: number;
  releaseAttempts?: number;
};
function launch(s: RealScenario) {
  const child = fork(resolve('scripts/acceptance/harness-real-worker.ts'), [JSON.stringify(s)], {
    execPath: process.execPath,
    execArgv: ['--import', 'tsx'],
    silent: true,
    env: {
      ...process.env,
      HARNESS_REAL_BASE_URL: provider!.baseUrl,
      HARNESS_REAL_MODEL_ID: provider!.model.modelId,
      HARNESS_REAL_RELAY_KEY: provider!.apiKey
    }
  });
  workers.add(child);
  // Retain bounded local diagnostics, never print arbitrary provider errors.
  let diagnostics = '';
  child.stderr!.on('data', (b: Buffer) => {
    diagnostics = (diagnostics + b.toString()).slice(-5000);
  });
  const messages: Message[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  child.on('message', (m) => {
    messages.push(m as Message);
    wake?.();
  });
  const exit = new Promise<void>((done, reject) => {
    child.once('error', reject);
    child.once('exit', () => {
      ended = true;
      workers.delete(child);
      wake?.();
      done();
    });
  });
  return {
    child,
    exit,
    async next(): Promise<Message> {
      const end = Date.now() + 180000;
      while (!messages.length) {
        if (ended) throw new Error(`worker_exited_without_result:${diagnostics}`);
        if (Date.now() > end) throw new Error('real_worker_timeout');
        await new Promise<void>((done) => {
          const timer = setTimeout(done, 500);
          wake = () => {
            clearTimeout(timer);
            done();
          };
        });
      }
      return messages.shift()!;
    }
  };
}
try {
  const isolatedConfig = process.env.HARNESS_REAL_LOCAL_CONFIG;
  const connectedSource =
    process.env.ACCEPTANCE_MODEL_SOURCE ?? process.env.KEECO_ACCEPTANCE_DATA_ROOT;
  if (!isolatedConfig && !connectedSource) {
    throw new Error(
      'Set HARNESS_REAL_LOCAL_CONFIG, ACCEPTANCE_MODEL_SOURCE or KEECO_ACCEPTANCE_DATA_ROOT.'
    );
  }
  provider = isolatedConfig
    ? await openLocalHarnessGateway(isolatedConfig)
    : await openConnectedCodingModel(
        connectedSource!,
        process.env.ACCEPTANCE_MODEL_ID ?? 'sophnet/qwen3.7-max'
      );
  report.model = provider.model;
  report.calls = provider.calls;
  report.unverified =
    provider.model.outputContinuationProtocol === 'durable-output-v1'
      ? ['truncation concurrency matrix not included in this runner']
      : [
          'real truncation continuation and concurrent followup/cancellation: remote gateway does not advertise durable-output-v1'
        ];
  const loaded = await loadConfig(resolve('.local/test-database.yaml'));
  if (!loaded.database) throw new Error('isolated_database_required');
  pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
  await migrate(pool, resolve('migrations'), schema);
  await pool.query(
    'CREATE TABLE harness_real_effects(id text PRIMARY KEY,run_id text NOT NULL,kind text NOT NULL,body jsonb NOT NULL)'
  );
  const store = new PgRunStore(pool);
  const ledger = new PgRunLedgerPort(pool);
  const modes = (
    process.env.HARNESS_REAL_CASES ??
    'none,input-once,model-receipt-once,tool-receipt-once,input-exhausted,model-receipt-exhausted,tool-receipt-exhausted,model-intent-exhausted,model-entry-exhausted,tool-intent-exhausted,processed,settled,followup,cancel-tool-receipt,cancel-inflight,settlement-retry,budget-limit,deadline-limit,release-retry'
  ).split(',');
  for (const fault of modes) {
    const s: RealScenario = {
      schema,
      runId: newEntityId(),
      tenantId: newEntityId(),
      conversationId: newEntityId(),
      publicationId: newEntityId(),
      accountId: newEntityId(),
      inputId: newEntityId(),
      followupId: newEntityId(),
      resume: false,
      fault
    };
    assert.equal(
      (
        await store.submitRun({
          runId: s.runId,
          taskId: newEntityId(),
          tenantId: s.tenantId,
          workspaceId: newEntityId(),
          authority: 'isolated-real-acceptance',
          idempotencyKey: s.runId,
          idempotencyDigest: s.runId,
          prompt: 'Real Harness recovery',
          tools: [],
          budget: {
            maxCalls:
              fault === 'budget-limit' ? 1 : fault === 'approval-policy-unavailable' ? 3 : 20,
            maxAttemptsPerCall: 3,
            runDeadlineMs: 180000
          },
          binding: null,
          principal: null,
          history: null,
          now: new Date(),
          executionKind: 'harness'
        })
      ).outcome,
      'created'
    );
    const before = provider.calls.length;
    console.log(JSON.stringify({ stage: 'start', fault }));
    const first = launch(s);
    let result = await first.next();
    const saved = await ledger.loadCorrelations(s.runId);
    const receipts = saved
      .filter((c) => c.receipt)
      .map((c) => ({ id: c.callId, receipt: c.receipt }));
    let restarted = false;
    if (result.kind === 'paused') {
      first.child.kill('SIGKILL');
      await first.exit;
      const deadline = Date.now() + 10000;
      while (true) {
        const row = (
          await pool.query<{ expired: boolean }>(
            'SELECT lease_expires_at<=clock_timestamp() AS expired FROM agent_session_mappings WHERE run_id=$1',
            [s.runId]
          )
        ).rows[0];
        if (row?.expired) break;
        assert(Date.now() < deadline, 'lease must expire naturally');
        await delay(200);
      }
      const second = launch({ ...s, resume: true });
      result = await second.next();
      await second.exit;
      restarted = true;
    } else await first.exit;
    if (restarted) {
      for (const prior of saved) {
        if (prior.writerFence && prior.receipt)
          await assert.rejects(
            () =>
              ledger.recordReceipt({ ...prior, writerFence: prior.writerFence! }, prior.receipt!),
            { name: 'LateWriteError' }
          );
      }
    }
    const calls = await ledger.loadCorrelations(s.runId);
    const inputs = await ledger.loadRunInputs(s.runId);
    const effects: { kind: string; body: object }[] = (
      await pool.query<{ kind: string; body: object }>(
        'SELECT kind,body FROM harness_real_effects WHERE run_id=$1 ORDER BY id',
        [s.runId]
      )
    ).rows;
    const modelCount = effects.filter((e) => e.kind === 'model').length;
    const toolCount = effects.filter((e) => e.kind === 'tool').length;
    await provider.refreshCalls?.();
    const actual = provider.calls.slice(before);
    report.lastScenario = {
      fault,
      result,
      calls,
      inputs,
      effects,
      events: (
        await pool.query(
          'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
          [`session:${s.runId}`]
        )
      ).rows
    };
    const blocked = fault === 'model-entry-exhausted' || fault === 'tool-intent-exhausted';
    const cancelled = fault.startsWith('cancel-');
    assert.deepEqual(
      inputs.map((i) => i.inputId),
      fault === 'followup' ? [s.inputId, s.followupId] : [s.inputId],
      'all durable inputs retain their original identity and order'
    );
    if (fault === 'followup')
      assert(
        calls.some(
          (c) =>
            typeof c.receipt?.result === 'object' &&
            c.receipt.result !== null &&
            'text' in c.receipt.result &&
            String(c.receipt.result.text).includes('FOLLOWUP_OK')
        ),
        'the real answer must consume the followup'
      );
    if (fault === 'approval-policy-unavailable') {
      assert.equal(result.kind, 'done', JSON.stringify(result));
      assert(['failed', 'succeeded'].includes((await store.getRun(s.runId))!.status));
      assert(
        inputs.every((i) => i.processedAt),
        'denied input must converge'
      );
      assert.equal(toolCount, 0, 'a missing approval policy must never execute the tool');
      assert(modelCount > 0 && modelCount <= 3, 'real inference remains bounded');
    } else if (['budget-limit', 'deadline-limit', 'settlement-retry'].includes(fault)) {
      assert.equal(result.kind, 'done', JSON.stringify(result));
      assert.equal((await store.getRun(s.runId))?.status, 'failed');
      assert(
        inputs.every((i) => i.processedAt),
        'blocked inputs must converge'
      );
      assert.equal(toolCount, fault === 'settlement-retry' ? 1 : 0);
      assert.equal(modelCount, fault === 'settlement-retry' ? 2 : 1);
      if (fault === 'settlement-retry') assert.equal(result.settlementAttempts, 5);
    } else if (cancelled) {
      assert.equal(result.kind, 'refused', JSON.stringify(result));
      assert.equal((await store.getRun(s.runId))?.status, 'canceled');
      assert.equal(modelCount, 1);
      assert.equal(toolCount, fault === 'cancel-tool-receipt' ? 1 : 0);
      if (fault === 'cancel-inflight')
        assert(calls.some((c) => c.receipt?.outcome === 'cancelled'));
    } else if (blocked) {
      assert.equal((await store.getRun(s.runId))?.status, 'failed');
      if (fault === 'tool-intent-exhausted') {
        assert.equal(result.kind, 'refused', JSON.stringify(result));
        assert(
          result.error?.startsWith('input_reconciliation_required:'),
          'unproven input completion is refused explicitly'
        );
        assert(
          inputs.every((i) => !i.processedAt),
          'failure must not forge processing receipts'
        );
      } else {
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert(inputs.every((i) => i.processedAt));
      }
      assert(
        calls.some((call) => call.dispatchState === 'external-unknown'),
        'unknown external effects remain explicit'
      );
      assert.equal(modelCount, fault === 'model-entry-exhausted' ? 0 : 1);
      assert.equal(toolCount, 0);
    } else {
      if (fault === 'settled') assert.equal(result.kind, 'refused');
      else {
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert.equal(result.settled?.outcome, 'succeeded', JSON.stringify(result));
        if (fault === 'release-retry') assert.equal(result.releaseAttempts, 2);
      }
      assert.equal((await store.getRun(s.runId))?.status, 'succeeded');
      assert.equal(inputs.length, fault === 'followup' ? 2 : 1);
      assert(inputs.every((i) => i.processedAt));
      assert.equal(toolCount, 1, 'side effect must execute once');
      assert.equal(modelCount, fault === 'followup' ? 3 : 2, 'recovery must not repeat inference');
    }
    assert.equal(actual.length, modelCount, 'every model dispatch reaches the real gateway once');
    assert(
      actual.every(
        (c) =>
          c.status === 'succeeded' ||
          (fault === 'cancel-inflight' && c.status === 'acceptance_client_disconnected')
      ),
      JSON.stringify(actual)
    );
    for (const saved of receipts)
      assert.deepEqual(
        calls.find((c) => c.callId === saved.id)?.receipt,
        saved.receipt,
        'recovery preserves receipts'
      );
    const events: { seq: number; event: { type: string } }[] = (
      await pool.query<{ seq: number; event: { type: string } }>(
        'SELECT seq,event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
        [`session:${s.runId}`]
      )
    ).rows;
    assert.equal(
      events.filter((r) => r.event.type === 'user/message').length,
      inputs.filter((i) => i.acceptedAt).length,
      'no duplicated input events'
    );
    assert(
      actual.filter((c) => c.status === 'succeeded').every((c) => c.billingReceipts === 1),
      'real successful calls each carry exactly one gateway billing receipt'
    );
    const check = {
      fault,
      passed: true,
      restarted,
      blocked,
      cancelled,
      staleReceiptWritesRejected: restarted
        ? saved.filter((c) => c.writerFence && c.receipt).length
        : 0,
      actualModelRequests: actual.length,
      toolExecutions: toolCount,
      inputCount: inputs.length,
      receiptCount: calls.filter((c) => c.receipt).length,
      result
    };
    delete report.lastScenario;
    checks.push(check);
    console.log(JSON.stringify(check));
    await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  }
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : 'unknown';
  console.error(JSON.stringify({ passed: false, error: report.error }));
  process.exitCode = 1;
} finally {
  for (const child of workers) child.kill('SIGKILL');
  await Promise.all(
    [...workers].map((child) => new Promise<void>((done) => child.once('exit', () => done())))
  );
  await provider?.close();
  if (pool) {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
