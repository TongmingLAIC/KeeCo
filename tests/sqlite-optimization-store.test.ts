import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, afterEach } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  OptimizationRegistry,
  OptimizationService,
  budgetSchema,
  optimizationDigest as digest,
  optimizationHoldoutDigest,
  optimizationModelView,
  type OptimizationPorts,
  type OptimizationSuite
} from '@keeco/optimization-runtime';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';
import { agentOptimizerContribution } from '@keeco/agent-optimizer';
import { openSqliteOptimizationStore } from '../apps/api/src/local-optimization-store.js';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(kind: 'skill' | 'agent' = 'skill') {
  const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
  const root = await mkdtemp(join(tmpdir(), 'keeco-optimizer-store-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const store = await openSqliteOptimizationStore(db),
    registry = new OptimizationRegistry();
  const dispose = registry.register(
    kind === 'skill' ? skillOptimizerContribution() : agentOptimizerContribution()
  );
  const suite: OptimizationSuite = {
    id: newEntityId(),
    digest: digest('suite'),
    repeats: 1,
    minGain: 0.05,
    development: Array.from({ length: 8 }, (_, i) => ({
      id: `dev-${i}`,
      prompt: `dev:${i}`,
      checks: ['OK'],
      critical: true,
      weight: 1
    })),
    holdout: Array.from({ length: 8 }, (_, i) => ({
      id: `hidden-${i}`,
      prompt: `HIDDEN-SECRET:${i}`,
      checks: ['OK'],
      critical: true,
      weight: 1
    }))
  };
  const base = {
    entityId: newEntityId(),
    revisionId: newEntityId(),
    digest: digest('baseline'),
    name: 'baseline',
    instruction: 'old',
    snapshot: {}
  };
  const ports: OptimizationPorts = {
    authorize: vi.fn(async () => {}),
    capture: vi.fn(async () => base),
    suite: vi.fn(async () => suite),
    validate: vi.fn(async () => {}),
    tokenReservation: () => 100,
    generate: vi.fn(async (input) => ({
      content:
        input.responseFormat === 'json_object'
          ? JSON.stringify({ instruction: 'better', hypothesis: '改善失败处理' })
          : input.instructions.includes('better')
            ? 'OK'
            : 'BAD',
      totalTokens: 10,
      modelFingerprint: 'fixed'
    })),
    execute: async (input) => input.call([input.instruction], input.prompt),
    check: (output, check) => output === check,
    adopt: vi.fn(async () => ({
      entityId: base.entityId,
      revisionId: newEntityId(),
      digest: digest('published')
    })),
    recover: vi.fn(async () => undefined)
  };
  const service = new OptimizationService(store, registry, ports);
  const prepare = async (budget = {}) => {
    const job = await service.accept(actor, kind, {
      inputId: newEntityId(),
      inputSeq: 1,
      requirement: '优化'
    });
    return service.configure(actor, job.id, job.version, {
      targetId: base.entityId,
      suiteId: suite.id,
      budget: budgetSchema.parse({ maxIterations: 2, ...budget })
    });
  };
  return { actor, store, registry, dispose, ports, service, prepare, suite, base };
}
it('restores the persisted model origin for a new worker without a caller invocation', async () => {
  const f = await setup();
  const ready = await f.prepare({ maxIterations: 1 });
  const modelOrigin = {
    runId: newEntityId(),
    sessionId: f.actor.sessionId,
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 1,
    bindingDigest: 'retained',
    principal: {
      tenantId: f.actor.tenantId,
      workspaceId: newEntityId(),
      subjectId: f.actor.userId,
      subjectKind: 'user' as const,
      source: 'automation' as const
    },
    modelIdentifier: null,
    modelCatalogId: null,
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: null
  };
  await f.store.locked(f.actor, ready.id, async (job, save) => {
    job.modelOrigin = modelOrigin;
    await save();
  });
  const reloaded = (await f.store.get(f.actor, ready.id))!;
  const service = new OptimizationService(f.store, f.registry, f.ports);
  const result = await service.run(f.actor, ready.id, reloaded.version);
  expect(vi.mocked(f.ports.generate).mock.calls.length).toBeGreaterThan(0);
  for (const [input] of vi.mocked(f.ports.generate).mock.calls)
    expect(input.actor.modelOrigin).toEqual(modelOrigin);
  expect((await f.store.get(f.actor, ready.id))?.modelOrigin).toEqual(modelOrigin);
  expect(optimizationModelView(result)).not.toHaveProperty('modelOrigin');
});

for (const kind of ['skill', 'agent'] as const)
  it(`${kind}: selects exact best, isolates holdout and only adopts after a human decision`, async () => {
    const f = await setup(kind),
      ready = await f.prepare(),
      job = await f.service.run(f.actor, ready.id, ready.version);
    expect(job.state).toBe('reviewing');
    expect(job.bestId).toBe(job.candidates[0]!.id);
    expect(job.candidates[1]!.failure).toBe('optimization_duplicate_candidate');
    expect(job.final?.eligible).toBe(true);
    expect(job.final?.gainLowerBound).toBeGreaterThan(0);
    expect(f.ports.adopt).not.toHaveBeenCalled();
    const proposals = vi
      .mocked(f.ports.generate)
      .mock.calls.map(([c]) => c)
      .filter((c) => c.responseFormat === 'json_object');
    expect(proposals).toHaveLength(2);
    expect(JSON.stringify(proposals)).not.toContain('HIDDEN-SECRET');
    expect(JSON.stringify(optimizationModelView(job))).not.toContain('hidden-');
    expect(job.executions).toHaveLength(32);
    const input = {
      reviewId: job.review!.id,
      digest: job.review!.digest,
      decision: 'adopt' as const,
      source: 'button' as const
    };
    await expect(
      f.service.decide(f.actor, job.id, { ...input, digest: digest('changed') })
    ).rejects.toThrow('review_changed');
    const published = await f.service.decide(f.actor, job.id, input);
    expect(published.state).toBe('adopted');
    expect(published.review?.decision?.userId).toBe(f.actor.userId);
    await f.service.decide(f.actor, job.id, input);
    expect(f.ports.adopt).toHaveBeenCalledTimes(1);
  });

it('keeps cancellation visible during external work and marks interrupted model effects unknown without replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-optimizer-crash-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    let store = await openSqliteOptimizationStore(db);
    const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
    const registry = new OptimizationRegistry();
    registry.register(skillOptimizerContribution());
    const service = new OptimizationService(store, registry, {
      authorize: async () => {},
      capture: async () => {
        throw new Error('Unexpected resource capture');
      },
      suite: async () => {
        throw new Error('Unexpected suite read');
      },
      validate: async () => {},
      generate: async () => {
        throw new Error('Recovery must not call a model');
      },
      execute: async () => {
        throw new Error('Recovery must not execute');
      },
      check: () => false,
      tokenReservation: () => 100,
      adopt: async () => {
        throw new Error('Recovery must not adopt');
      },
      recover: async () => undefined
    });
    const job = await service.accept(actor, 'skill', {
      inputId: newEntityId(),
      inputSeq: 1,
      requirement: 'Recover'
    });
    await store.locked(actor, job.id, async (current, save) => {
      current.state = 'running';
      current.activeStep = { id: newEntityId(), kind: 'model', tokenReservation: 100 };
      current.usage.reservedTokens = 100;
      await save();
      await store.recoverInterrupted(actor, job.id);
      expect((await store.get(actor, job.id))?.state).toBe('running');
      await store.cancel(actor, job.id);
      await save();
      expect(current.cancelRequested).toBe(true);
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    store = await openSqliteOptimizationStore(db);
    await store.recoverInterrupted(actor, job.id);
    await store.recoverInterrupted(actor, job.id);
    const recovered = await store.get(actor, job.id);
    expect(recovered).toMatchObject({
      state: 'cancelled',
      failure: 'optimization_interrupted_no_replay',
      usage: { reservedTokens: 100, unknownCalls: 1 },
      activeStep: { outcomeUnknown: true }
    });
    expect(await store.get({ ...actor, userId: newEntityId() }, job.id)).toBeNull();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps optimization jobs and holdout claims recorded before the timestamp columns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-optimizer-legacy-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    await db.migrate('session-optimizations', 1, [
      {
        script: true,
        sql: `CREATE TABLE session_optimizations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,input_id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),cancel_requested INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,UNIQUE(tenant_id,owner_user_id,session_id,input_id));
      CREATE TABLE optimization_holdout_uses(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,suite_digest TEXT NOT NULL,job_id TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,suite_digest));`
      }
    ]);
    const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
    const job = {
      ...actor,
      id: newEntityId(),
      kind: 'skill' as const,
      version: 0,
      state: 'collecting' as const,
      pin: skillOptimizerContribution().pin,
      origin: { inputId: newEntityId(), inputSeq: 1, requirement: 'optimize' },
      budget: budgetSchema.parse({}),
      candidates: [],
      usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
      cancelRequested: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      suite: {
        id: newEntityId(),
        digest: digest('suite'),
        repeats: 1,
        minGain: 0.05,
        development: [],
        holdout: []
      }
    };
    await db.query('INSERT INTO session_optimizations VALUES(?,?,?,?,?,?,?,?)', [
      job.id,
      ...Object.values(actor),
      job.origin.inputId,
      JSON.stringify(job),
      1,
      job.createdAt
    ]);
    await db.query('INSERT INTO optimization_holdout_uses VALUES(?,?,?,?)', [
      actor.tenantId,
      actor.userId,
      optimizationHoldoutDigest(job),
      job.id
    ]);
    for (const _open of ['upgraded', 'reopened']) {
      const store = await openSqliteOptimizationStore(db);
      expect(await store.get(actor, job.id)).toEqual({ ...job, cancelRequested: true });
      await expect(store.claimHoldout(job)).rejects.toThrow('optimization_holdout_already_used');
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    expect(
      (await db.query('SELECT updated_at FROM session_optimizations')).rows[0]?.['updated_at']
    ).toBe(job.createdAt);
    expect(
      (await db.query('SELECT created_at FROM optimization_holdout_uses')).rows[0]?.['created_at']
    ).toBe(job.createdAt);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
