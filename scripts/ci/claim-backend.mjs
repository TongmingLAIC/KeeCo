import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertIdentity, ciDirectory, digest, readJson } from './common.mjs';
import { validatePlan } from './test-plan.mjs';
import { validateResult } from './run-tests.mjs';

export function loadQueuePlan() {
  const path = join(ciDirectory, 'plan/plan.json');
  const plan = readJson(path);
  assertIdentity(plan);
  validatePlan(plan);
  return { plan, planDigest: digest(readFileSync(path)) };
}

export function completedBatches(plan, planDigest, previous, attempt) {
  const latest = new Map();
  for (const path of globSync('**/report.json', { cwd: previous })) {
    const report = readJson(join(previous, path));
    if (report.attempt >= attempt || report.planDigest !== planDigest) continue;
    assertIdentity(report, plan);
    assert(plan.suites[report.suite], `Unexpected previous suite: ${report.suite}`);
    const old = latest.get(report.suite);
    assert(old?.attempt !== report.attempt, `Duplicate receipt: ${report.suite}`);
    if (!old || old.attempt < report.attempt) latest.set(report.suite, report);
  }
  const done = new Set();
  for (const [name, report] of latest) {
    if (report.exitCode || !report.result?.success) continue;
    try {
      validateResult(report, plan.suites[name]);
      done.add(name);
    } catch {
      // A failed coverage/critical assertion must run again too.
    }
  }
  return done;
}

// Only worker 1 writes grants. Each requester has at most one outstanding ticket.
export function batchesForWorker(names, worker, workerCount) {
  assert(Number.isInteger(worker) && worker >= 1 && worker <= workerCount);
  return names.filter((_, index) => index % workerCount === worker - 1);
}

// On a failed-job rerun, the original dispatcher may not be scheduled. Its
// durable grants identify each worker's unfinished work. Only worker 1 can
// recover work it had not yet granted when its own job was interrupted.
export function retryBatches(names, done, worker, workerCount) {
  return batchesForWorker(names, worker, workerCount).filter((name) => !done.has(name));
}
