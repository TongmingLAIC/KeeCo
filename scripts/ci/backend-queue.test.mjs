import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { backendBatches } from './backend-queue.mjs';
import { openBatchRunner } from './backend-batch-runner.mjs';
import { batchesForWorker, completedBatches, retryBatches } from './claim-backend.mjs';
import { readJson, root } from './common.mjs';
import { validateResult } from './run-tests.mjs';

test('guided batches preserve both projects, shrink to one and have no fixed worker', async () => {
  const groups = Object.fromEntries(
    ['unit', 'serial'].map((p, i) => [
      'backend-' + p,
      Array.from({ length: i ? 408 : 1590 }, (_, n) => `tests/${p}-${n}.test.ts`)
    ])
  );
  const batches = backendBatches(groups, 8);
  for (const project of ['unit', 'serial']) {
    const group = batches.filter((b) => b.project === project);
    let remaining = groups['backend-' + project].length;
    for (const { files } of group) {
      assert.equal(files.length, Math.min(50, Math.ceil(remaining / 16)));
      remaining -= files.length;
    }
    assert.deepEqual(group.flatMap((b) => b.files).sort(), groups['backend-' + project].sort());
  }
});

test('batch ownership covers every worker and retries only incomplete assigned work', () => {
  const names = Array.from({ length: 30 }, (_, i) => `backend-unit-batch-${i + 1}`);
  const workers = [1, 2, 3, 4];
  const assignments = new Map(
    workers.map((worker) => [worker, batchesForWorker(names, worker, workers.length)])
  );
  const assigned = [...assignments.values()].flat();
  assert.deepEqual(assigned.slice().sort(), names.slice().sort());
  assert.equal(new Set(assigned).size, names.length);
  const done = new Set(names.slice(0, 12));
  for (const worker of workers) {
    assert.deepEqual(
      retryBatches(names, done, worker, workers.length),
      assignments.get(worker).filter((name) => !done.has(name))
    );
  }
});

test('warm Vitest returns only the claimed batch and partial reruns preserve only validated receipts', async (t) => {
  const originalExitCode = process.exitCode;
  // The deliberately failing inner Vitest case also sets its host process exit code.
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'keeco-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'vitest.config.mjs'), "export default {test:{name:'unit'}}");
  const plan = { sha: 'abc', runId: 'queue-test', suites: {} };
  const files = ['green', 'red', 'skipped'];
  for (const [i, f] of files.entries()) {
    writeFileSync(
      join(dir, f + '.test.js'),
      `import {it,expect} from 'vitest'; it${i === 2 ? '.skip' : ''}('case',()=>expect(true).toBe(${i !== 1}));`
    );
    plan.suites['backend-unit-batch-' + (i + 1)] = {
      group: 'backend-unit',
      files: [f + '.test.js']
    };
  }
  const previous = join(dir, 'reports');
  mkdirSync(previous);
  const runner = await openBatchRunner(plan, 'digest', previous, dir);
  try {
    for (const [i, name] of Object.keys(plan.suites).entries()) {
      assert.equal(await runner.run(name), i !== 1);
      const r = readJson(join(previous, name, 'report.json'));
      assert.deepEqual(
        r.result.files.map((f) => f.path),
        plan.suites[name].files
      );
      assert.equal(r.result.skipped, i === 2 ? 1 : 0);
      if (i !== 1) validateResult(r, plan.suites[name]);
    }
  } finally {
    await runner.close();
  }
  assert.deepEqual(
    [
      ...completedBatches(plan, 'digest', previous, Number(process.env.GITHUB_RUN_ATTEMPT || 1) + 1)
    ].sort(),
    ['backend-unit-batch-1', 'backend-unit-batch-3']
  );
});

test('plugin-only preparation schedules backend plugin-unit tests without system suites', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeco-queue-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { createPlan } = await import('./test-plan.mjs');
  const plan = createPlan(root, dir, false, 'plugins');
  assert.deepEqual(Object.keys(plan.suites), ['plugin-unit']);
  assert.deepEqual(Object.keys(plan.groups), ['plugin-unit']);
  assert(plan.suites['plugin-unit'].files.length > 0);
  assert(
    plan.suites['plugin-unit'].files.includes(
      'packages/plugins/src/modules/sessions/tests/thermal-indexes.test.ts'
    )
  );
});

test('backend Vitest projects apply CI testTimeout and KEECO_CI_HOOK_TIMEOUT overrides', async () => {
  const { createVitest } = await import('vitest/node');
  const prev = process.env.KEECO_CI_HOOK_TIMEOUT;
  const projectTimeouts = async (hookTimeoutEnv) => {
    if (hookTimeoutEnv === undefined) delete process.env.KEECO_CI_HOOK_TIMEOUT;
    else process.env.KEECO_CI_HOOK_TIMEOUT = hookTimeoutEnv;
    const vitest = await createVitest('test', {
      root,
      watch: false,
      maxWorkers: 1,
      testTimeout: 180000
    });
    try {
      return Object.fromEntries(
        vitest.projects.map((p) => [
          p.name,
          { testTimeout: p.config.testTimeout, hookTimeout: p.config.hookTimeout }
        ])
      );
    } finally {
      await vitest.close();
    }
  };
  try {
    assert.deepEqual(await projectTimeouts(undefined), {
      unit: { testTimeout: 180000, hookTimeout: 30000 },
      serial: { testTimeout: 180000, hookTimeout: 60000 }
    });
    assert.deepEqual(await projectTimeouts('120000'), {
      unit: { testTimeout: 180000, hookTimeout: 120000 },
      serial: { testTimeout: 180000, hookTimeout: 120000 }
    });
  } finally {
    if (prev === undefined) delete process.env.KEECO_CI_HOOK_TIMEOUT;
    else process.env.KEECO_CI_HOOK_TIMEOUT = prev;
  }
});
