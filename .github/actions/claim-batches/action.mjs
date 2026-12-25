import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ciDirectory, root, writeJson } from '../../../scripts/ci/common.mjs';
import {
  loadQueuePlan,
  batchesForWorker,
  completedBatches,
  retryBatches
} from '../../../scripts/ci/claim-backend.mjs';
import { suiteEnvironment } from '../../../scripts/ci/test-plan.mjs';

import { backendMatrix } from '../../../scripts/ci/impact.mjs';

const { plan, planDigest } = loadQueuePlan();
const names = Object.keys(plan.suites).filter((name) => name.startsWith('backend-'));
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const worker = Number(process.env.WORKER_ID);
const epoch = Number(process.env.PLAN_ATTEMPT);
const previous = join(ciDirectory, 'previous');
mkdirSync(previous, { recursive: true });
const done = completedBatches(plan, planDigest, previous, attempt);
const workerCount = backendMatrix(plan.scope).length;
const env = suiteEnvironment(plan.suites[names[0]]);
// The Vitest process has no use for the action's artifact credentials.
for (const key of [
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN'
])
  delete env[key];
const child = fork(join(root, 'scripts/ci/backend-batch-runner.mjs'), [], { env });
const stopped = once(child, 'exit').then(([code, signal]) => {
  throw Error(`Vitest worker exited: ${code ?? signal}`);
});
async function exchange(command) {
  const response = once(child, 'message');
  if (command !== undefined) child.send(command);
  return (await Promise.race([response, stopped]))[0];
}
try {
  if ((await exchange()) !== 'ready') throw Error('Vitest worker did not initialize');
  const batches = [];
  const started = Date.now();
  const assigned =
    attempt === epoch
      ? batchesForWorker(names, worker, workerCount)
      : retryBatches(names, done, worker, workerCount);
  for (const name of assigned) {
    batches.push(name);
    console.log(`Worker ${worker}: ${name} (${plan.suites[name].files.length} files)`);
    if (!(await exchange(name))) process.exitCode = 1;
  }
  const files = batches.reduce((count, name) => count + plan.suites[name].files.length, 0);
  const durationMs = Date.now() - started;
  writeJson(join(ciDirectory, 'reports', 'worker.json'), {
    worker: process.env.WORKER_ID,
    attempt,
    batches,
    files,
    durationMs
  });
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Claimed ${batches.length} batches, ${files} files in ${(durationMs / 60000).toFixed(1)} minutes.\n`
  );
} finally {
  if (child.connected) child.send(null);
  // Also observe a crash during shutdown.
  await stopped.catch((error) => {
    if (child.exitCode !== 0) throw error;
  });
}
