import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { summarizeMeasurements } from '@keeco/monitor';
import { summarizeHarnessReport } from '../../scripts/acceptance/harness-efficiency-summary.mjs';

function measures(result) {
  const { profile: p, displayMs, firstByteMs } = result.turns[0];
  const stages = Object.entries(p.stages).filter(([name]) => !name.startsWith('run.get/'));
  return {
    firstByteMs,
    firstVisibleAnswerMs: result.firstVisibleAnswerMs,
    settledMs: result.elapsedMs,
    displayMs,
    modelMs: p.modelMs,
    hostMs: p.hostMs,
    settlementTailMs: p.settlementTailMs,
    statements: p.storage.statements,
    readBytes: p.storage.readBytes,
    writeBytes: p.storage.writeBytes,
    storageMs: p.storage.wallMs,
    hostReadBytes: p.storageBySource.host.readBytes,
    ...Object.fromEntries(
      Object.entries(p.storageBySource.host.sums ?? {}).map(([key, value]) => [
        'hostStorageSum/' + key,
        value
      ])
    ),
    pollReadBytes: p.storage.readBytes - p.storageBySource.host.readBytes,
    polls: p.stages['session.items.total']?.count ?? 0,
    ...Object.fromEntries(stages.map(([key, row]) => [key + 'Ms', row.wallMs]))
  };
}

function signature(r) {
  const turn = r.turns[0];
  return {
    fixture: r.fixture,
    status: turn.status,
    publicAnswerCopies: turn.publicAnswerCopies,
    authorize: turn.profile.stages['model.authorize']?.count,
    tools: r.tools.map((t) => [t.name, t.callId, t.ok, t.dispatched, t.receiptCharacters]),
    calls: r.providerCalls.map((c) => [c.purpose, c.status, c.usage, c.continuity.kind])
  };
}

function compare(rows) {
  const pairs = Map.groupBy(rows, (r) => r.sample);
  return Array.from(pairs, ([sample, group]) => {
    const terminal = group.find((r) => r.pollMs === 0);
    const poll = group.find((r) => r.pollMs === 100);
    assert(group.length === 2 && terminal && poll);
    assert.deepEqual(signature(terminal), signature(poll));
    const a = measures(terminal),
      b = measures(poll);
    return {
      sample,
      first: group[0].id,
      delta: Object.fromEntries(
        Object.keys(a)
          .filter((k) => k in b)
          .map((k) => [k, Math.round(1000 * (b[k] - a[k])) / 1000])
      )
    };
  });
}

function summarize(rows) {
  const steps = rows.flatMap((r) => r.turns[0].profile.steps);
  const calls = rows.flatMap((r) => r.providerCalls);
  const continuity = Object.groupBy(
    calls,
    (c) => c.continuity?.reason ?? c.continuity?.kind ?? 'unknown'
  );
  const timings = rows.map((r) => r.turns[0].profile);
  const distribution = (list) =>
    summarizeMeasurements(
      list.map((step) => ({
        hostMs: step.hostMs,
        storageMs: step.hostStorage.wallMs,
        ...step.hostStorage.sums,
        readBytes: step.hostStorage.readBytes,
        requestBytes: step.requestBytes,
        ledgerBytes: step.allCalls.readBytes
      }))
    );
  return {
    n: rows.length,
    tasks: summarizeMeasurements(rows.map(measures)),
    continuity: Object.fromEntries(Object.entries(continuity).map(([k, v]) => [k, v.length])),
    steps: distribution(steps),
    byStep: Object.fromEntries(
      Object.entries(Object.groupBy(steps, (s) => s.step)).map(([i, list]) => [
        i,
        distribution(list)
      ])
    ),
    callers: summarizeMeasurements(
      timings.map((p) =>
        Object.fromEntries(
          Object.entries(p.stages)
            .filter(([key]) => key.startsWith('run.get/'))
            .map(([key, row]) => [key, row.count])
        )
      )
    ),
    storage: summarizeMeasurements(
      timings.map((p) =>
        Object.fromEntries(
          Object.entries(p.storageByLabel).flatMap(([key, row]) =>
            ['readBytes', 'count', 'wallMs'].map((field) => [key + '/' + field, row[field]])
          )
        )
      )
    )
  };
}

export async function summarizeBaseline(dir, referenceDir) {
  const workloads = {};
  for (const id of ['fixed', 'growing']) {
    const report = JSON.parse(await readFile(join(dir, id + '.json'), 'utf8'));
    if (referenceDir) {
      const prior = JSON.parse(await readFile(join(referenceDir, id + '.json'), 'utf8'));
      assert.equal(report.taskDigest, prior.taskDigest);
      const comparable = (data) =>
        data.results.map((r) => {
          assert(r.passed && r.reconciliation.ok && r.fixture?.requestDigests?.length === 30);
          return [r.id, r.sample, r.pollMs, signature(r)];
        });
      assert.deepEqual(comparable(report), comparable(prior));
    }
    const { overall } = summarizeHarnessReport(report);
    assert(overall.n > 0 && overall.n === overall.passed && overall.reconciliation.ok);
    assert(!(report.unassigned?.attempts || report.unassigned?.receipts));
    for (const r of report.results) {
      assert(r.fixture?.synthetic && r.fixture.growing === (id === 'growing'));
      assert.equal(r.turns[0].profile.steps.length, 30);
      assert.equal(r.turns[0].profile.storage.failed, 0);
      assert.equal(!!r.turns[0].profile.stages['session.items.total'], !!r.pollMs);
    }
    const pairs = compare(report.results);
    workloads[id] = {
      accounting: overall.reconciliation,
      unknownUsageRate: overall.unknownUsageRate,
      pairs,
      pollMinusTerminal: summarizeMeasurements(pairs.map((pair) => pair.delta)),
      terminal: summarize(report.results.filter((r) => !r.pollMs)),
      poll: summarize(report.results.filter((r) => r.pollMs))
    };
  }
  await writeFile(join(dir, 'comparison.json'), JSON.stringify(workloads, null, 2) + '\n', {
    mode: 0o600
  });
}

if (import.meta.main) await summarizeBaseline(process.argv[2], process.argv[3]);
