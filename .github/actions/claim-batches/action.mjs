import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { DefaultArtifactClient } from '@actions/artifact';
import { ciDirectory, root, writeJson } from '../../../scripts/ci/common.mjs';
import {
  loadQueuePlan,
  completedBatches,
  dispatchBatches,
  requestedBatches,
  retryBatches
} from '../../../scripts/ci/claim-backend.mjs';
import { suiteEnvironment } from '../../../scripts/ci/test-plan.mjs';

import { backendMatrix } from '../../../scripts/ci/impact.mjs';

const { plan, planDigest } = loadQueuePlan();
const names = Object.keys(plan.suites).filter((name) => name.startsWith('backend-'));
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const worker = Number(process.env.WORKER_ID);
const epoch = Number(process.env.PLAN_ATTEMPT);
const prefix = `ci-queue-${epoch}-${planDigest.slice(0, 16)}-`;
const client = new DefaultArtifactClient();
const marker = join(ciDirectory, 'claim.txt');
writeFileSync(marker, process.env.WORKER_ID + '\n');
// Use the run-wide REST listing, not uniqueness or visibility across job-scoped uploads.
const endpoint = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/artifacts`;
const tags = new Map();
const messages = new Set();
const abort = new globalThis.AbortController();
let reading;
async function refresh() {
  for (let page = 1; ; page++) {
    const headers = { authorization: `Bearer ${process.env.GH_TOKEN}` };
    const cached = tags.get(page);
    if (cached?.etag) headers['if-none-match'] = cached.etag;
    const res = await globalThis.fetch(`${endpoint}?per_page=100&page=${page}`, {
      headers,
      signal: abort.signal
    });
    if (res.status === 304) {
      if (!cached.next) break;
      continue;
    }
    if (!res.ok)
      throw Error(`Queue artifact listing failed: HTTP ${res.status} ${await res.text()}`);
    const { artifacts } = await res.json();
    for (const artifact of artifacts) {
      if (artifact.name.startsWith(prefix) && !artifact.expired)
        messages.add(artifact.name.slice(prefix.length));
    }
    const next = res.headers.get('link')?.includes('rel="next"');
    tags.set(page, { etag: res.headers.get('etag'), next });
    if (!next) break;
  }
  return messages;
}
const mailbox = {
  read() {
    reading ??= refresh().finally(() => {
      reading = undefined;
    });
    return reading;
  },
  wait: () => delay(5000, undefined, { signal: abort.signal }),
  async send(message) {
    await client.uploadArtifact(prefix + message, [marker], ciDirectory, {
      retentionDays: 2,
      compressionLevel: 0
    });
    messages.add(message);
  }
};
const previous = join(ciDirectory, 'previous');
mkdirSync(previous, { recursive: true });
const done = completedBatches(plan, planDigest, previous, attempt);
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
  async function consume() {
    const queue =
      attempt === epoch
        ? requestedBatches(worker, mailbox)
        : retryBatches(names, done, await mailbox.read(), worker);
    for await (const name of queue) {
      batches.push(name);
      console.log(`Worker ${worker}: ${name} (${plan.suites[name].files.length} files)`);
      if (!(await exchange(name))) process.exitCode = 1;
    }
  }
  const workers = backendMatrix(plan.scope).map((entry) => entry.worker);
  await Promise.all([
    consume(),
    worker === 1 && attempt === epoch ? dispatchBatches(names, workers, mailbox) : undefined
  ]);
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
  abort.abort();
  if (child.connected) child.send(null);
  // Also observe a crash during shutdown.
  await stopped.catch((error) => {
    if (child.exitCode !== 0) throw error;
  });
}
