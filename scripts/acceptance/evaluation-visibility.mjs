// Full HTTP/UI projection acceptance with controlled benchmark/model responses.
// This proves observability, persistence and authorization, NOT model capability.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore } from '@keeco/session';
import {
  CreatorRegistry,
  CreatorService,
  SqlCreatorStore,
  creatorDigest
} from '@keeco/creator-runtime';
import { skillCreatorContribution } from '@keeco/skill-creator';
import {
  OptimizationRegistry,
  OptimizationService,
  SqlOptimizationStore,
  budgetSchema
} from '@keeco/optimization-runtime';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';
import {
  BenchmarkRegistry,
  EvaluationService,
  SqlEvaluationStore,
  EvaluationError,
  evaluationDigest as digest
} from '@keeco/evaluation';
import { buildApp } from '../../apps/api/dist/app.js';

const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database, 'Independent TEST database required');
const schema = `evaluation_visibility_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-evaluation-visibility-'));
const cookieName = `test_${schema}`;
const database = { ...loaded.database, schema };
const pool = createPool(database, () => {});
const origin = 'http://127.0.0.1:4327';
const report = {
  schema,
  origin,
  resultClass: 'controlled-observability-not-model-score',
  checks: [],
  cleaned: false
};
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
let app, closing, cookie, liveController, liveWork;
const save = () =>
  writeFileSync('.local/evaluation-visibility-http.json', JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  });
async function close() {
  if (closing) return closing;
  closing = (async () => {
    liveController?.abort();
    await liveWork?.catch(() => {});
    try {
      await app?.close();
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        report.remainingSchemas = (
          await pool.query(
            'SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1',
            [schema]
          )
        ).rows;
        assert.deepEqual(report.remainingSchemas, []);
        report.cleaned = true;
      } finally {
        await pool.end();
        rmSync(directory, { recursive: true, force: true });
        save();
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    artifacts: { directory },
    server: { host: '127.0.0.1', port: 4327 },
    identity: { mode: 'local-default', localOrigin: origin, cookieName },
    runtime: { tenantId: newEntityId() },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  const start = async () => {
    app = (await buildApp(config)).app;
    await app.listen({ host: '127.0.0.1', port: 4327 });
  };
  await start();
  const boot = await fetch(`${origin}/api/v1/auth/local-default`, {
    method: 'POST',
    headers: { origin, 'x-keeco-local-bootstrap': '1', 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(boot.status, 200);
  cookie = boot.headers
    .getSetCookie()
    .find((v) => v.startsWith(`${cookieName}=`))
    .split(';')[0];
  const get = async (path, authenticated = true) =>
    fetch(`${origin}${path}`, { headers: authenticated ? { cookie } : {} });
  const me = await (await get('/api/v1/me')).json();
  const actor = { tenantId: me.tenantId, userId: me.id, sessionId: newEntityId() };
  assert.ok(actor.tenantId && actor.userId);
  const sessions = pgSessionStore(pool);
  await sessions.createSession({
    ...actor,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: actor.userId,
    title: '评测过程隔离验收（协议替身）',
    now: new Date()
  });
  report.sessionId = actor.sessionId;
  const benchmarkRegistry = new BenchmarkRegistry();
  let failFinal = false,
    hold = false,
    releaseHold;
  const bench = {
    key: 'visibility-acceptance',
    pin: {
      plugin: 'visibility-acceptance',
      version: '1',
      digest: digest('code'),
      configDigest: digest('config')
    },
    descriptor: {
      name: '可视化验收（协议替身）',
      kinds: ['skill'],
      metric: 'reward',
      source: 'controlled-fixture'
    },
    resolve: async () => [
      {
        name: '可视化验收（协议替身）',
        repeats: 1,
        minimumScore: 1,
        limitations: ['仅验证过程展示、持久化与权限，不代表模型能力成绩。'],
        budget: { maxTrials: 60, maxModelCalls: 60, maxCallsPerTrial: 2, maxWallTimeMs: 600000 },
        tasks: ['development', 'final'].flatMap((purpose) =>
          [1, 2].map((n) => ({
            key: `${purpose}-document-${n}`,
            digest: digest([purpose, n]),
            environmentDigest: digest('environment'),
            verifierDigest: digest('verifier'),
            purpose
          }))
        )
      }
    ],
    preflight: async () => {},
    executeTrial: async (input) => {
      await input.onPhase?.('executing');
      if (hold)
        await new Promise((resolveHold, reject) => {
          releaseHold = resolveHold;
          input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
        });
      await delay(80, undefined, { signal: input.signal });
      await input.call([input.candidate.instruction], input.task.key);
      await input.onPhase?.('verifying');
      await delay(80, undefined, { signal: input.signal });
      if (failFinal && input.task.purpose === 'final' && input.candidate.instruction === 'fixed')
        throw new EvaluationError('skillsbench_verifier_failed');
      const passed = input.candidate.instruction === 'fixed';
      return {
        reward: passed ? 1 : 0,
        passed,
        totalTokens: 4,
        modelFingerprint: 'controlled-model',
        runtime: 'controlled-runtime',
        environment: {},
        diagnostics: passed ? [] : ['document_output_missing'],
        artifacts: [
          {
            path: '/private/acceptance/native-result.json',
            bytes: 20,
            digest: digest('controlled-result')
          }
        ]
      };
    }
  };
  benchmarkRegistry.register(bench);
  const evaluation = new EvaluationService(
    benchmarkRegistry,
    new SqlEvaluationStore(postgresEngine(pool, { detached: true }))
  );
  const plan = (await evaluation.catalog())[0];
  const registry = new CreatorRegistry();
  registry.register(skillCreatorContribution());
  const optimizerRegistry = new OptimizationRegistry();
  optimizerRegistry.register(skillOptimizerContribution());
  const contents = new Map();
  const creator = new CreatorService({
    registry,
    store: new SqlCreatorStore(postgresIsolatedEngine(pool)),
    authorize: async () => {},
    evaluation: {
      service: evaluation,
      call: () => async () => ({
        content: '{}',
        totalTokens: 4,
        modelFingerprint: 'controlled-model'
      })
    },
    optimization: {
      pins: () => ({ skill: optimizerRegistry.resolve('skill').pin }),
      ensure: async () => {},
      propose: async () => ({ instruction: 'fixed', hypothesis: '协议替身：修正输出' })
    },
    domains: {
      skill: {
        prepareAutomaticDraft: async () => {},
        save: async (input) => {
          const draft = {
            kind: 'skill',
            entityId: input.previous?.entityId ?? newEntityId(),
            name: input.content.name,
            summary: input.content.description,
            version: (input.previous?.version ?? 0) + 1,
            digest: creatorDigest(input.content)
          };
          contents.set(draft.digest, input.content);
          return draft;
        },
        freeze: async (input) => {
          const snapshot = { instruction: contents.get(input.draft.digest).instruction };
          return {
            id: newEntityId(),
            draft: input.draft,
            snapshot,
            digest: creatorDigest(snapshot)
          };
        },
        test: async (input) => ({
          id: newEntityId(),
          executionId: newEntityId(),
          candidateDigest: input.candidate.digest,
          examplesDigest: creatorDigest(input.examples),
          passed: true,
          results: input.examples.map((e) => ({
            input: e.input,
            output: 'OK',
            passed: true,
            detail: 'controlled'
          }))
        }),
        validate: async () => {},
        publish: async () => {
          throw Error('Acceptance never publishes');
        }
      }
    }
  });
  const creationPath = `/api/v1/sessions/${actor.sessionId}/creations`;
  const observe = async (work, path, property, progressOf) => {
    let done = false;
    const states = new Set();
    const pending = work().finally(() => {
      done = true;
    });
    void pending.catch(() => {});
    while (!done) {
      const response = await get(path);
      assert.equal(response.status, 200);
      const jobs = (await response.json())[property];
      for (const job of jobs) {
        const p = progressOf(job);
        if (p) states.add(`${p.purpose}:${p.role}:${p.phase}:${p.completed}`);
      }
      await delay(30);
    }
    return { result: await pending, states: [...states] };
  };
  const create = (instruction) =>
    creator.create(
      actor,
      'skill-creator',
      {
        name: '文档技能（验收）',
        description: '过程可视化隔离验收',
        instruction,
        examples: [{ input: '生成文档', expectation: 'OK' }],
        benchmarkPlanId: plan.id
      },
      newEntityId()
    );
  const draft = await create('broken');
  const creation = await observe(
    () => creator.test(actor, draft.id, draft.version),
    creationPath,
    'creations',
    (j) => j.artifacts[0]?.benchmark?.progress
  );
  assert.equal(creation.result.state, 'tested');
  assert.ok(creation.states.some((s) => s.includes('no-skill:executing')));
  assert.ok(creation.states.some((s) => s.includes('candidate:verifying')));
  assert.ok(creation.states.some((s) => s.startsWith('final:')));
  report.creationStates = creation.states;
  let view = (await (await get(creationPath)).json()).creations.find((j) => j.id === draft.id);
  assert.equal(view.artifacts[0].benchmark.evidence.length, 4);
  const evidenceUrl = view.artifacts[0].benchmark.evidence.at(-1).url;
  const response = await get(evidenceUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const proof = await response.json();
  assert.equal(proof.evidence.integrity, 'verified');
  assert.ok(!JSON.stringify(proof).includes('/private/'));
  assert.equal((await get(evidenceUrl, false)).status, 401);
  assert.notEqual((await get(evidenceUrl.replace(actor.sessionId, newEntityId()))).status, 200);
  assert.equal((await get(evidenceUrl.replace(proof.evidence.id, newEntityId()))).status, 404);
  check('creator_live_stages_repair_final_progress_and_protected_evidence');
  const baseline = {
    entityId: newEntityId(),
    revisionId: newEntityId(),
    name: '文档技能优化（验收）',
    instruction: 'old',
    digest: digest('baseline'),
    snapshot: {}
  };
  const optimizer = new OptimizationService(
    new SqlOptimizationStore(postgresIsolatedEngine(pool)),
    optimizerRegistry,
    {
      authorize: async () => {},
      capture: async () => baseline,
      validate: async () => {},
      suite: async () => ({
        id: plan.id,
        digest: plan.digest,
        development: [],
        holdout: [],
        minGain: 0,
        repeats: 1,
        benchmark: plan
      }),
      tokenReservation: () => 100,
      generate: async (input) => ({
        content:
          input.responseFormat === 'json_object'
            ? JSON.stringify({ instruction: 'fixed', hypothesis: '协议替身修复' })
            : '{}',
        totalTokens: 4,
        modelFingerprint: 'controlled-model'
      }),
      execute: async () => {
        throw Error('native path only');
      },
      check: () => true,
      evaluation,
      adopt: async () => {
        throw Error('Acceptance never adopts');
      },
      recover: async () => undefined
    }
  );
  let job = await optimizer.accept(actor, 'skill', {
    inputId: newEntityId(),
    inputSeq: 1,
    requirement: '隔离优化验收'
  });
  job = await optimizer.configure(actor, job.id, job.version, {
    targetId: baseline.entityId,
    suiteId: plan.id,
    budget: budgetSchema.parse({ maxIterations: 1 })
  });
  const optimizationPath = `/api/v1/sessions/${actor.sessionId}/optimizations`;
  // Distinct lineage still uses the same public tasks; use a separate actor session/plan claim scope by clearing
  // ONLY this temporary schema's exposure records between independent acceptance scenarios.
  await pool.query('DELETE FROM evaluation_final_uses');
  failFinal = true;
  const optimized = await observe(
    () => optimizer.run(actor, job.id, job.version),
    optimizationPath,
    'optimizations',
    (j) => j.benchmarkProgress
  );
  assert.equal(optimized.result.state, 'failed');
  assert.equal(optimized.result.benchmarkProgress.errorCode, 'skillsbench_verifier_failed');
  assert.equal(optimized.result.benchmarkProgress.stoppedAtPhase, 'verifying');
  assert.ok(optimized.states.some((s) => s.includes('baseline:executing')));
  assert.equal(optimized.result.benchmarkReceipts.length, 4); // includes completed final baseline even after candidate failure
  report.optimizationStates = optimized.states;
  const optView = (await (await get(optimizationPath)).json()).optimizations.find(
    (j) => j.id === job.id
  );
  assert.equal(optView.benchmarkEvidence.length, 4);
  assert.equal((await get(optView.benchmarkEvidence.at(-1).url)).status, 200);
  assert.equal((await get(optView.benchmarkEvidence.at(-1).url, false)).status, 401);
  check('optimizer_live_stages_failure_reason_and_prior_evidence_retained');
  failFinal = false;
  const stopDraft = await create('broken');
  hold = true;
  const controller = new AbortController();
  const stopped = creator
    .test(actor, stopDraft.id, stopDraft.version, controller.signal)
    .catch(() => {});
  while (!releaseHold) await delay(20);
  controller.abort();
  await stopped;
  hold = false;
  const cancelled = await creator.get(actor, stopDraft.id);
  assert.equal(cancelled.artifacts[0].benchmark.progress.phase, 'cancelled');
  assert.ok(cancelled.artifacts[0].benchmark.progress.finishedAt);
  check('cancellation_stops_progress_clock_and_retains_counts');
  await app.close();
  await start();
  view = (await (await get(creationPath)).json()).creations.find((j) => j.id === draft.id);
  assert.equal(view.artifacts[0].benchmark.progress.phase, 'completed');
  assert.equal((await get(evidenceUrl)).status, 200);
  check('app_restart_restores_progress_and_evidence');
  save();
  if (process.argv.includes('--browser')) {
    // Keep one real, persisted in-flight run for browser inspection. SIGUSR1 releases it.
    await pool.query('DELETE FROM evaluation_final_uses');
    hold = true;
    releaseHold = undefined;
    const live = await create('broken');
    liveController = new AbortController();
    liveWork = creator.test(actor, live.id, live.version, liveController.signal);
    void liveWork.catch(() => {});
    process.on('SIGUSR1', () => {
      hold = false;
      releaseHold?.();
    });
    console.log(
      `BROWSER ${origin}/session/${actor.sessionId} PID ${process.pid}; SIGUSR1 resumes; SIGTERM cleans`
    );
    await new Promise(() => {});
  }
} finally {
  await close();
}
