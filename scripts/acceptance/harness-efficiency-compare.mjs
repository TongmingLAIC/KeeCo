import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decimalToPicos, formatPicos } from '@keeco/usage/money';
import { aggregate, summarizeHarnessReport } from './harness-efficiency-summary.mjs';

const families = {
  response: ['brief'],
  input: ['direct', 'attachment'],
  execution: ['planned', 'graph'],
  readback: ['core-readback', 'readback'],
  history: ['history', 'history-compact'],
  operations: ['project-read', 'automation-list'],
  catalog: ['catalog-status'],
  'cross-resource': ['project-catalog'],
  office: ['office', 'office-natural', 'office-route'],
  delivery: ['office-ppt']
};
const indexFamilies = (families) =>
  new Map(Object.entries(families).flatMap(([name, ids]) => ids.map((id) => [id, name])));
const realTasks = indexFamilies(families);
const transferTasks = indexFamilies({
  control: ['control'],
  single: ['model', 'skill'],
  ambiguous: ['ambiguous'],
  access: ['blocked', 'scope'],
  missing: ['missing'],
  inventory: ['inventory'],
  operation: ['memory', 'creation'],
  reuse: ['reuse']
});
const detailTasks = new Map(
  ['skill', 'plugin', 'agent', 'mcp', 'model', 'workflow'].map((kind) => ['read-' + kind, kind])
);
const key = ({ id, sample }) => id + '#' + sample;

function checkedSamples(report, tasks) {
  const fixture = tasks !== realTasks;
  if (fixture) {
    const digest = report.results?.[0]?.fixture?.requestDigest;
    assert(
      report.inference === 'fixture' &&
        Number.isSafeInteger(report.repeats) &&
        report.repeats > 0 &&
        /^[a-f0-9]{64}$/.test(digest) &&
        report.results.length === report.repeats * tasks.size &&
        report.results.every(
          (row) => row.fixture?.synthetic === true && row.fixture.requestDigest === digest
        ),
      'Expected a complete synthetic resource benchmark'
    );
  } else
    assert(
      (report.inference === undefined || report.inference === 'isolated') &&
        Number.isSafeInteger(report.requestLimit) &&
        report.requestLimit > 0 &&
        report.results?.every((row) => row.fixture === undefined),
      'Only isolated inference reports can be compared'
    );
  assert(
    report.model && report.protocol && /^[a-f0-9]{64}$/.test(report.taskDigest),
    'Missing run identity'
  );
  // Only the final sweep accounts for attempts outside individual sessions.
  assert(
    report.unassigned?.attempts === 0 && report.unassigned.receipts === 0,
    'Incomplete attempt ledger'
  );
  const { samples, overall } = summarizeHarnessReport(report);
  assert(overall.n && overall.graded === overall.n, 'Expected a nonempty, fully graded report');
  assert(overall.reconciliation.ok, 'Provider calls and usage receipts do not reconcile');
  if (!fixture) {
    assert(overall.reconciliation.attempts <= report.requestLimit, 'Request limit exceeded');
    const usageOnly =
      report.inference === 'isolated' &&
      report.spendLimitMicros === undefined &&
      report.pricingDigest === undefined &&
      report.results.every((row) =>
        row.usage.every(({ currency, costDecimal }) => currency === null && costDecimal === null)
      );
    assert(
      usageOnly || (Number.isSafeInteger(report.spendLimitMicros) && report.spendLimitMicros > 0),
      'Expected a spend limit or explicitly unpriced usage'
    );
  }
  const rows = new Map(samples.map((row) => [key(row), row]));
  const repeats = report.repeats ?? Math.max(...samples.map((row) => row.sample));
  assert(rows.size === samples.length, 'Duplicate sample');
  assert(
    samples.every(
      (row) =>
        tasks.has(row.id) &&
        row.sample > 0 &&
        row.sample <= repeats &&
        row.status !== 'unknown' &&
        row.metrics.elapsedMs !== null &&
        row.searches &&
        (!row.passed || row.status === 'succeeded')
    ) && rows.size === new Set(samples.map((row) => row.id)).size * repeats,
    'Missing or invalid task sample'
  );
  if (fixture) {
    for (const [i, sample] of samples.entries()) {
      const { fixture, providerCalls, tools } = report.results[i];
      const bytes = (name) =>
        providerCalls.reduce((sum, call) => {
          const value = call.anatomy?.[name];
          assert(Number.isSafeInteger(value) && value >= 0, 'Missing measured request size');
          return sum + value;
        }, 0);
      assert(Number.isSafeInteger(fixture.addedDefinitions) && fixture.addedDefinitions >= 0);
      assert(sample.metrics.toolCalls !== null);
      if (tasks === detailTasks) {
        const kind = tasks.get(sample.id);
        const operation = (kind === 'plugin' ? 'plugins' : kind) + '.read';
        assert(
          fixture.operation === operation &&
            tools.some((tool) => tool.name === operation && tool.dispatched && tool.ok),
          'Missing detail read receipt'
        );
      }
      Object.assign(sample.metrics, {
        requestBytes: bytes('requestBytes'),
        schemaBytes: bytes('schemaBytes'),
        addedDefinitions: fixture.addedDefinitions,
        automatic: Number(fixture.automatic === true),
        detailReads: tools.filter((tool) =>
          /^(?:plugins|agent|mcp|model|workflow|skill)\.read$/.test(tool.name)
        ).length
      });
    }
  }
  return rows;
}

function metrics(rows, fixture) {
  const { n, passed, metrics: m, totalCost, costPerSuccess } = aggregate(rows);
  const total = (field) => (m[field]?.n === n ? m[field].total : null);
  const searches = rows.flatMap((row) => row.searches);
  const counts = (key) =>
    Object.fromEntries(
      [...Map.groupBy(searches, (row) => row[key])]
        .filter(([name]) => name)
        .map(([name, calls]) => [name, calls.length])
    );
  return {
    n,
    passed,
    passRate: passed / n,
    // Scripted usage tests the ledger only. Compare measured bytes and physical calls instead.
    ...(fixture
      ? {
          totalRequestBytes: m.requestBytes.total,
          meanRequestBytes: m.requestBytes.total / n,
          p95RequestBytes: m.requestBytes.p95,
          totalSchemaBytes: m.schemaBytes.total,
          addedDefinitions: m.addedDefinitions.total,
          automaticOperations: m.automatic.total,
          detailReads: m.detailReads.total,
          toolAttempts: m.toolAttempts.total,
          toolCalls: m.toolCalls.total,
          modelCalls: m.modelCalls.total
        }
      : {
          totalCost,
          costPerSuccess,
          finalCharacters: total('finalCharacters'),
          reasoningCharacters: total('reasoningCharacters'),
          inputTokens: total('inputTokens'),
          outputTokens: total('outputTokens'),
          uncachedInputTokens: total('uncachedInputTokens'),
          cacheReadTokens: total('cacheReadTokens'),
          cacheHitRate:
            total('inputTokens') && total('cacheReadTokens') !== null
              ? total('cacheReadTokens') / total('inputTokens')
              : null,
          totalTokens: m.tokens.total,
          tokensPerSuccess: passed ? m.tokens.total / passed : null,
          p95Tokens: m.tokens.p95
        }),
    totalElapsedMs: m.elapsedMs.total,
    meanElapsedMs: m.elapsedMs.total / n,
    elapsedMsPerSuccess: passed ? m.elapsedMs.total / passed : null,
    p50ElapsedMs: m.elapsedMs.p50,
    p95ElapsedMs: m.elapsedMs.p95,
    meanModelCalls: m.modelCalls.total / n,
    meanSearchCalls: searches.length / n,
    meanSearchRounds: m.searchRounds?.n === n ? m.searchRounds.total / n : null,
    callsBySearchTool: counts('name'),
    callsByCatalogScope: counts('scope')
  };
}

function difference(before, after) {
  const delta = {};
  for (const [name, value] of Object.entries(after)) {
    if (name === 'callsBySearchTool' || name === 'callsByCatalogScope') continue;
    const previous = before[name];
    if (value == null || previous == null) delta[name] = null;
    else if (typeof value === 'number') delta[name] = value - previous;
    else
      delta[name] =
        value.currency === previous.currency
          ? {
              currency: value.currency,
              costDecimal: formatPicos(
                decimalToPicos(value.costDecimal) - decimalToPicos(previous.costDecimal)
              )
            }
          : null;
  }
  return delta;
}

export function summarizeResourceReads(report) {
  const rows = [...checkedSamples(report, detailTasks).values()];
  const groups = Map.groupBy(rows, (row) => detailTasks.get(row.id));
  return {
    synthetic: true,
    overall: metrics(rows, true),
    newTools: metrics(
      rows.filter((row) => row.id !== 'read-skill'),
      true
    ),
    byDomain: Object.fromEntries(
      [...groups].map(([domain, samples]) => [domain, metrics(samples, true)])
    )
  };
}

export function compareHarnessReports(before, after, { fixture = false, vary } = {}) {
  assert(vary === undefined || (!fixture && ['guidance', 'effort'].includes(vary)));
  // Pick one manifest for both sides. checkedSamples rejects partial and mixed suites.
  const reads = fixture && detailTasks.has(before.results?.[0]?.id);
  const familyOf = reads ? detailTasks : fixture ? transferTasks : realTasks;
  const left = checkedSamples(before, familyOf);
  const right = checkedSamples(after, familyOf);
  if (fixture)
    assert(
      before.results[0].fixture.requestDigest === after.results[0].fixture.requestDigest,
      'Synthetic requests differ'
    );
  for (const field of [
    'taskDigest',
    'model',
    'protocol',
    'contextLength',
    'maxOutputTokens',
    'requestLimit',
    'spendLimitMicros',
    'plansEnabled',
    'reuseModelTransport',
    'parameterProfileDigest',
    ...(vary === 'guidance' ? [] : ['sessionGuidanceVersion']),
    ...(vary === 'effort' ? [] : ['reasoningEffort']),
    'sessionContinuityVersion'
  ])
    assert(before[field] === after[field], 'Reports differ in ' + field);
  if (before.pricingDigest && after.pricingDigest)
    assert(before.pricingDigest === after.pricingDigest, 'Reports differ in pricing');
  assert(
    left.size === right.size && [...left.keys()].every((id) => right.has(id)),
    'Unpaired task samples'
  );
  const rows = [...left.values()];
  const grouped = Map.groupBy(rows, (row) => familyOf.get(row.id));
  const compare = (samples) => {
    const baseline = metrics(samples, fixture);
    const candidate = metrics(
      samples.map((row) => right.get(key(row))),
      fixture
    );
    return { baseline, candidate, delta: difference(baseline, candidate) };
  };
  const byFamily = Object.fromEntries(
    [...grouped].map(([name, samples]) => [name, compare(samples)])
  );
  const average = (side) =>
    Object.values(byFamily).reduce((sum, group) => sum + group[side].passRate, 0) / grouped.size;
  const changed = rows.filter((row) => row.passed !== right.get(key(row)).passed);
  return {
    taskDigest: before.taskDigest,
    ...(vary ? { vary } : {}),
    ...(fixture
      ? {
          synthetic: true,
          requestDigest: before.results[0].fixture.requestDigest,
          ...(reads
            ? { newTools: compare(rows.filter((row) => row.id !== 'read-skill')) }
            : {
                byScenario: Object.fromEntries(
                  [...Map.groupBy(rows, (row) => row.id)].map(([id, samples]) => [
                    id,
                    compare(samples)
                  ])
                )
              })
        }
      : { pricingVerified: Boolean(before.pricingDigest && after.pricingDigest) }),
    gained: changed.filter((row) => !row.passed).map(key),
    lost: changed.filter((row) => row.passed).map(key),
    equalFamilyPassRate: {
      baseline: average('baseline'),
      candidate: average('candidate'),
      delta: average('delta')
    },
    overall: compare(rows),
    byFamily
  };
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  const fixture = paths[0] === '--fixture';
  if (fixture) paths.shift();
  const vary = paths[0]?.startsWith('--vary=') ? paths.shift().slice(7) : undefined;
  assert(
    paths.length === 2 || (fixture && paths.length === 1),
    'Pass baseline and candidate reports, or --fixture with two transfer reports or one or two detail reports'
  );
  const reports = await Promise.all(
    paths.map(async (path) => JSON.parse(await readFile(path, 'utf8')))
  );
  const summary =
    reports.length === 1
      ? summarizeResourceReads(reports[0])
      : compareHarnessReports(...reports, { fixture, vary });
  console.log(JSON.stringify(summary, null, 2));
}
