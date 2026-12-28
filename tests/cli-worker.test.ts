import { accountWorld } from './helpers/account-world.js';
import { Context } from '@keeco/cordis';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type AppConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore, type ModelClient } from '@keeco/agent-runtime';
import { composeExecutionWorker, type ExecutionWorkerOptions } from '@keeco/execution-plane';
import {
  cordisHost,
  executionCompositionScope,
  openComposition,
  resolveProfile,
  workerBundle,
  workerCapabilityBundle,
  type Composition
} from '@keeco/plugins';
import { workerCommand } from '../apps/cli/src/worker.js';

/**
 * O06/P17 independent execution worker: the same domain service, store
 * contract and dispatch semantics as the API's in-process pump, composed as
 * a standalone process profile. These tests run against private schemas in
 * integration PostgreSQL (.local/test-database.yaml) — the worker has no
 * non-database profile by design.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const hasDatabase = existsSync(databaseConfig);

class BlockingModel implements ModelClient {
  readonly id = 'worker-blocking';
  started = 0;
  current = 0;
  max = 0;
  private gates: Array<() => void> = [];

  async generate(): Promise<{ content: string | null; toolCalls: [] }> {
    this.started += 1;
    this.current += 1;
    this.max = Math.max(this.max, this.current);
    try {
      await new Promise<void>((resolve) => this.gates.push(resolve));
      return { content: 'worker released', toolCalls: [] };
    } finally {
      this.current -= 1;
    }
  }

  releaseAll(): void {
    for (const release of this.gates.splice(0)) release();
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const start = Date.now();
  for (;;) {
    if (await condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const databaseCleanup: (() => Promise<unknown>)[] = [];
let currentConfig: AppConfig;
async function makeConfig(): Promise<AppConfig> {
  return currentConfig;
}
afterEach(async () => {
  for (const close of databaseCleanup.splice(0).reverse()) await close();
});

async function submitRun(
  config: AppConfig,
  idempotencyKey: string,
  prompt: string,
  options: { tenantId?: string; workspaceId?: string; sealed?: boolean } = {}
) {
  // Direct ledger submission (trusted-local profile: no binding): the run a
  // Gateway process accepted and this worker must pick up purely from PG.
  const pool = createPool(config.database!, () => {}, config.runtime.authority);
  try {
    const tenantId = options.tenantId ?? config.runtime.tenantId;
    const workspaceId = options.workspaceId ?? config.runtime.workspaceId;
    const store = new PgRunStore(
      pool,
      options.sealed
        ? {
            scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
            localPublicationId: null,
            scopeFor: executionCompositionScope
          }
        : undefined
    );
    const submitted = await store.submitRun({
      tenantId,
      workspaceId,
      runId: `run_${idempotencyKey}`,
      taskId: `task_${idempotencyKey}`,
      authority: config.runtime.authority,
      idempotencyKey,
      idempotencyDigest: `digest-${idempotencyKey}`,
      prompt,
      tools: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 300_000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date()
    });
    if (submitted.outcome !== 'created') throw new Error('run not created');
    // The driver intends the first model call at advance time; at store level
    // we write the same intent+outbox pair the service would.
    const run = submitted.run;
    const advanced = await store.advanceDriver(
      run.id,
      run.driverVersion,
      {
        status: 'running',
        driverState: {
          transcript: [{ role: 'user', content: prompt }],
          iteration: 0,
          pendingTools: []
        }
      },
      new Date()
    );
    if (!advanced) throw new Error('run did not advance');
    const call = await store.createCall({
      callId: `call_${idempotencyKey}`,
      runId: run.id,
      kind: 'model',
      capabilityId: 'model.generate',
      capabilityVersion: 'v1',
      input: { transcript: [{ role: 'user', content: prompt }], tools: [] },
      idempotencyKey: `${idempotencyKey}:model:1`,
      sideEffect: 'none',
      deadlineAt: null,
      now: new Date()
    });
    if (call.outcome !== 'created') throw new Error('model call not created');
    return run.id;
  } finally {
    await pool.end();
  }
}

describe.skipIf(!hasDatabase)('O06 execution worker (PostgreSQL)', () => {
  beforeEach(async () => {
    const world = await accountWorld(databaseCleanup, 'cli_worker');
    await world.app.close();
    currentConfig = { ...world.config, artifacts: null };
  });

  it('refuses composition without a database (a worker without the ledger is not a worker)', async () => {
    const config = await makeConfig();
    await expect(
      composeExecutionWorker({
        context: new Context(),
        config: { ...config, database: null },
        trustedLocal: true
      })
    ).rejects.toThrow(/需要.*数据库/);
  });

  it('refuses a published worker without an exact fenced owner before opening resources', async () => {
    const config = await makeConfig();
    const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
    for (const admission of [
      { scope, localPublicationId: 'publication' },
      {
        scope,
        localPublicationId: 'publication',
        owner: { ownerId: 'node', fence: 0 }
      },
      {
        scope,
        localPublicationId: 'publication',
        owner: { ownerId: 'node', fence: 1 },
        scopeFor: () => 'wrong-scope'
      }
    ]) {
      await expect(
        composeExecutionWorker({
          context: new Context(),
          config,
          trustedLocal: true,
          compositionAdmission: admission as NonNullable<
            ExecutionWorkerOptions['compositionAdmission']
          >
        })
      ).rejects.toThrow('已发布的执行 worker 需要精确且带栅栏的组合所有者。');
    }
  });

  it('refuses an Office-enabled worker without an application Cordis mount', async () => {
    const config = configSchema.parse({
      ...(await makeConfig()),
      artifacts: { directory: '/tmp/keeco-cordis-required' }
    });
    await expect(composeExecutionWorker({ context: new Context(), config })).rejects.toThrow(
      /Cordis Office 挂载/u
    );
  });

  it('leaves a bootstrap-owned pool open after normal close and failed preparation', async () => {
    const config = await makeConfig();
    const pool = createPool(config.database!, () => {});
    try {
      const worker = await composeExecutionWorker({
        context: new Context(),
        config,
        pool,
        trustedLocal: true
      });
      await worker.close();
      expect((await pool.query('SELECT 1 AS alive')).rows[0]?.alive).toBe(1);
      await expect(
        composeExecutionWorker({
          context: new Context(),
          config,
          pool,
          trustedLocal: true,
          mountCapability: async () => {
            throw new Error('candidate mount failed');
          }
        })
      ).rejects.toThrow('candidate mount failed');
      expect((await pool.query('SELECT 1 AS alive')).rows[0]?.alive).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('runs the CLI bootstrap with its pool alive through composition disposal', async () => {
    const config = await makeConfig();
    await expect(workerCommand(['--once', '--trusted-local'], config)).resolves.toBeUndefined();
  });

  it('releases activated capability owners when a later candidate mount fails', async () => {
    const config = await makeConfig();
    let budget: Context['budget'] | undefined;
    let document: Context['document'] | undefined;
    await expect(
      composeExecutionWorker({
        context: new Context(),
        config,
        trustedLocal: true,
        mountCapability: async (scope, registration) => {
          if (registration.name === '@keeco/agent-context')
            throw new Error('candidate context failed');
          const fiber = scope.plugin(registration.plugin, registration.config);
          await fiber;
          if (registration.name === '@keeco/execution-plane/budget') budget = scope.budget;
          if (registration.name === '@keeco/document') document = scope.document;
          return fiber;
        }
      })
    ).rejects.toThrow('candidate context failed');
    expect(budget?.released).toBe(true);
    expect(document?.released).toBe(true);
    await expect(
      budget?.quota.checkRequest({ tenantId: 'tenant', subject: 'test', limit: 1, windowMs: 1000 })
    ).rejects.toThrow(/预算插件已关闭。/);
  });

  it('reports cleanup failure together with the candidate activation error', async () => {
    const config = await makeConfig();
    const ownedFibers: Array<{ dispose(): Promise<unknown> }> = [];
    const diagnostics: string[] = [];
    const result = composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      onLog: (message) => diagnostics.push(message),
      mountCapability: async (scope, registration) => {
        if (registration.name === '@keeco/agent-context')
          throw new Error('candidate context failed');
        const fiber = scope.plugin(registration.plugin, registration.config);
        await fiber;
        ownedFibers.push(fiber);
        if (registration.name === '@keeco/execution-plane/budget')
          vi.spyOn(scope.budget, 'close').mockRejectedValueOnce(new Error('budget dispose failed'));
        return fiber;
      }
    });
    try {
      const failure: unknown = await result.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const aggregate = failure as AggregateError;
      expect(aggregate.message).toMatch(/cleanup was incomplete: budget-host/u);
      expect(aggregate.errors).toEqual([
        expect.objectContaining({ message: 'candidate context failed' }),
        expect.objectContaining({ message: 'budget dispose failed' })
      ]);
      expect(diagnostics).toContain('worker preparation cleanup failed (budget-host)');
    } finally {
      await Promise.allSettled(ownedFibers.map((fiber) => fiber.dispose()));
    }
  });

  it('executes a ledger-submitted run end-to-end through one drain pass', async () => {
    const config = await makeConfig();
    const model = new BlockingModel();
    const worker = await composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      modelClient: model
    });
    try {
      const runId = await submitRun(config, 'worker-e2e', 'hello worker');
      const pass = worker.runOnce();
      await waitFor(() => model.started === 1);
      model.releaseAll();
      expect(await pass).toBe(1);
      const pool = createPool(config.database!, () => {});
      try {
        const store = new PgRunStore(pool);
        const run = await store.getRun(runId);
        expect(run?.status).toBe('running'); // receipt settled; driver advance is the service's next step
        const calls = await store.listCalls(runId);
        expect(calls.find((c) => c.id === 'call_worker-e2e')?.status).toBe('succeeded');
      } finally {
        await pool.end();
      }
    } finally {
      await worker.close();
    }
  });

  it('dispatches a sealed static Run from another unpublished workspace', async () => {
    const config = await makeConfig();
    const model = new BlockingModel();
    const worker = await composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      modelClient: model,
      compositionAdmission: {
        scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
        localPublicationId: null,
        scopeFor: executionCompositionScope
      }
    });
    try {
      const runId = await submitRun(config, 'worker-other-workspace', 'hello', {
        tenantId: 'worker-other-tenant',
        workspaceId: 'worker-other-workspace',
        sealed: true
      });
      const pass = worker.runOnce();
      await waitFor(() => model.started === 1);
      model.releaseAll();
      expect(await pass).toBe(1);
      const pool = createPool(config.database!, () => {});
      try {
        expect((await new PgRunStore(pool).getRun(runId))?.status).toBe('running');
      } finally {
        await pool.end();
      }
    } finally {
      model.releaseAll();
      await worker.close();
    }
  });

  it('runs the same bounded-concurrency contract as the API pump', async () => {
    const config = await makeConfig();
    expect(config.runtime.maxConcurrentAttempts).toBeGreaterThanOrEqual(2);
    const model = new BlockingModel();
    const worker = await composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      modelClient: model
    });
    try {
      await submitRun(config, 'worker-cap-1', 'one');
      await submitRun(config, 'worker-cap-2', 'two');
      const pass = worker.runOnce();
      await waitFor(() => model.started === 2);
      // Real overlap inside the worker: both model calls on the wire at once.
      expect(model.current).toBe(2);
      model.releaseAll();
      expect(await pass).toBe(2);
      expect(model.max).toBe(2);
    } finally {
      await worker.close();
    }
  });

  it('drains in-flight work on close and claims nothing new afterwards', async () => {
    const config = await makeConfig();
    const model = new BlockingModel();
    const worker = await composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      modelClient: model
    });
    await submitRun(config, 'worker-drain', 'slow');
    worker.start();
    await waitFor(() => model.started === 1);
    // Close while the attempt is blocked: it must wait, not abandon the work.
    const closing = worker.close();
    let closedEarly = true;
    void closing.then(() => {
      closedEarly = false;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closedEarly).toBe(true); // close() is still waiting for the in-flight pass
    model.releaseAll();
    await closing;
    expect(worker.running).toBe(false);
    const pool = createPool(config.database!, () => {});
    try {
      const store = new PgRunStore(pool);
      const calls = await store.listCalls('run_worker-drain');
      expect(calls.find((c) => c.id === 'call_worker-drain')?.status).toBe('succeeded');
    } finally {
      await pool.end();
    }
  });

  it('composes the authenticated profile against the real schema (authority fail-closed wiring)', async () => {
    const config = await makeConfig();
    // No secrets block in the test config → the model authority is null and
    // every authenticated submission refuses; composition itself must still
    // assemble every read adapter against the real migrated schema.
    const worker = await composeExecutionWorker({ context: new Context(), config });
    expect(worker.service.scope.tenantId).toBe(config.runtime.tenantId);
    await worker.close();
  });

  it('mounts production worker capabilities through the checked Loader profile', async () => {
    const config = await makeConfig();
    const profile = resolveProfile([workerBundle, workerCapabilityBundle], cordisHost);
    const compositions = new Map<Context, Composition>();
    const mountedNames: string[] = [];
    const worker = await composeExecutionWorker({
      context: new Context(),
      config,
      trustedLocal: true,
      mountCapability(scope, registration) {
        let composition = compositions.get(scope);
        if (!composition) {
          composition = openComposition(scope, profile.entries);
          compositions.set(scope, composition);
        }
        mountedNames.push(registration.name);
        return composition.mount(registration);
      }
    });
    try {
      expect(mountedNames).toEqual([
        '@keeco/execution-plane/budget',
        '@keeco/document',
        '@keeco/agent-context',
        '@keeco/automation/creator',
        '@keeco/execution-plane/native-tools',
        '@keeco/execution-plane/agent-driver',
        '@keeco/execution-plane/agent-runs'
      ]);
    } finally {
      await worker.close();
      await Promise.all([...compositions.values()].map((composition) => composition.dispose()));
    }
  });
});
