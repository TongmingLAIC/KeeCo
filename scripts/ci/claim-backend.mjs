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
export async function dispatchBatches(names, workers, mailbox) {
  const tickets = workers.map(() => 1);
  let cursor = 0;
  while (cursor < names.length) {
    const messages = await mailbox.read();
    const grants = [];
    for (const [i, worker] of workers.entries()) {
      if (cursor === names.length) break;
      if (messages.has(`want-${worker}-${tickets[i]}`)) {
        grants.push(`give-${worker}-${tickets[i]++}-${names[cursor++]}`);
      }
    }
    if (!grants.length) await mailbox.wait();
    else for (const grant of grants) await mailbox.send(grant);
  }
  for (const [i, worker] of workers.entries())
    await mailbox.send(`give-${worker}-${tickets[i]}-end`);
}

export async function* requestedBatches(worker, mailbox) {
  for (let ticket = 1; ; ticket++) {
    const prefix = `give-${worker}-${ticket}-`;
    await mailbox.send(`want-${worker}-${ticket}`);
    const deadline = Date.now() + 20 * 60_000;
    for (;;) {
      const messages = await mailbox.read();
      const grant = [...messages].find((m) => m.startsWith(prefix));
      if (grant) {
        const name = grant.slice(prefix.length);
        if (name === 'end') return;
        yield name;
        break;
      }
      assert(
        Date.now() < deadline,
        `No dispatch for worker ${worker}, ticket ${ticket} in 20 minutes`
      );
      await mailbox.wait();
    }
  }
}

// On a failed-job rerun, the original dispatcher may not be scheduled. Its
// durable grants identify each worker's unfinished work. Only worker 1 can
// recover work it had not yet granted when its own job was interrupted.
export function retryBatches(names, done, messages, worker) {
  const owners = new Map();
  for (const message of messages) {
    const match = /^give-(\d+)-\d+-(backend-.+)$/.exec(message);
    if (!match) continue;
    assert(!owners.has(match[2]), `Duplicate grant: ${match[2]}`);
    owners.set(match[2], Number(match[1]));
  }
  return names.filter((name) => !done.has(name) && (owners.get(name) ?? 1) === worker);
}
