import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRunTools, summarizeHarnessReport } from './harness-efficiency-summary.mjs';
import { compareHarnessReports, summarizeResourceReads } from './harness-efficiency-compare.mjs';
import { scoreHarnessTask } from './harness-efficiency-score.mjs';
import { reconcileAttempts } from './harness-efficiency-usage.mjs';

const read = {
  sideEffect: 'none',
  activity: 'webRead',
  executionPin: { capability: 'web.fetch' },
  schemaDigest: 'v1',
  arguments: { url: 'private-value', options: { a: 1, b: 2 } }
};

test('counts repeated read arguments within a run without publishing the arguments', () => {
  const classify = classifyRunTools();
  assert.equal(classify({ ...read, notDispatched: true }).dispatched, false);
  assert.equal(classify({ ...read, sideEffect: 'idempotent' }).read, false);
  assert.equal(classify({ ...read, activity: 'fileWrite' }).read, false);
  assert.equal(classify(read).repeatedRead, false);
  const repeated = classify({
    ...read,
    arguments: { options: { b: 2, a: 1 }, url: 'private-value' }
  });
  assert.deepEqual(repeated, { dispatched: true, read: true, repeatedRead: true });
  assert.equal(classify({ ...read, schemaDigest: 'v2' }).repeatedRead, false);
  assert.equal(classify({ ...read, arguments: { url: 'other' } }).repeatedRead, false);
  assert.equal(classifyRunTools()(read).repeatedRead, false);
});

test('keeps failures in the distribution, excludes partial usage and separates scoring from status', () => {
  const classify = classifyRunTools();
  const report = summarizeHarnessReport({
    results: [
      {
        id: 'fixture',
        sample: 1,
        turns: [{ status: 'succeeded', final: 'private-value' }],
        passed: false,
        elapsedMs: 90,
        firstVisibleAnswerMs: 70,
        usage: [
          { currency: 'CNY', costDecimal: '0.100000000001' },
          { currency: 'USD', costDecimal: '0.25' }
        ],
        providerCalls: [{ usage: { total: 50 } }, { usage: { total: 75 } }],
        efficiency: { inputTokens: 100, outputTokens: 25, modelWallMs: 50 },
        tools: [
          {
            ...classify(read),
            ok: false,
            failure: { message: 'private-value' },
            resultElapsedMs: 2
          },
          { ...classify(read), ok: true, resultElapsedMs: 48 },
          { ...classify({ ...read, arguments: {} }), ok: true, resultElapsedMs: 26 },
          { ...classify({ ...read, notDispatched: true }), ok: false }
        ]
      },
      {
        id: 'other',
        sample: 1,
        turns: [{ status: 'timeout' }],
        passed: false,
        elapsedMs: 1000,
        usage: [
          { currency: 'CNY', costDecimal: '0.2' },
          { currency: null, costDecimal: null }
        ],
        providerCalls: [{ usage: { total: 3 } }, { usage: null }],
        tools: [{ name: 'web.fetch', ok: true }]
      }
    ]
  });
  const { overall, byScenario, samples } = report;
  assert.deepEqual(overall.statuses, { succeeded: 1, timeout: 1 });
  assert.equal(overall.passed, 0);
  assert.equal(overall.metrics.elapsedMs.p95, 1000);
  assert.equal(byScenario.fixture.metrics.elapsedMs.p95, 90);
  assert.equal(overall.metrics.modelCalls.total, 4);
  assert.equal(overall.metrics.usageReports.total, 3);
  assert.equal(overall.metrics.tokens.n, 1);
  assert.equal(overall.metrics.tokens.total, 125);
  assert.equal(overall.metrics.firstReadReceiptMs.p50, 26);
  assert.equal(overall.metrics.toolAttempts.total, 5);
  assert.equal(overall.metrics.toolCalls.total, 3);
  assert.equal(overall.metrics.toolCalls.n, 1);
  assert.equal(overall.metrics.repeatedReads.total, 1);
  assert.equal(overall.repeatedReadRate, 1 / 3);
  assert.equal(overall.metrics.pricedUsageEvents.total, 3);
  assert.equal(overall.metrics.usageEvents.total, 4);
  assert.deepEqual(overall.reportedCostByCurrency, {
    CNY: '0.300000000001',
    USD: '0.250000000000'
  });
  assert.equal(byScenario.other.repeatedReadRate, null);
  assert.equal(samples[1].metrics.repeatedReads, null);
  assert.equal(samples[1].metrics.tokens, null);
  assert(!JSON.stringify(report).includes('private-value'));
});

test('summarizes model requests and storage dispatches per task across complete turn profiles', () => {
  const turn = (count) => ({ profile: { storage: { count, statements: 12 } } });
  const { samples, overall, byScenario } = summarizeHarnessReport({
    results: [
      { id: 'task', turns: [turn(4), turn(5)], providerCalls: [{}, {}, {}] },
      { id: 'task', turns: [turn(0)], providerCalls: [], passed: false },
      { id: 'other', turns: [turn(3)], providerCalls: [{}] },
      { id: 'legacy', turns: [turn(7), {}] },
      { id: 'invalid', turns: [turn(-1)] },
      { id: 'missing', turns: [] }
    ]
  });
  assert.deepEqual(
    samples.map((row) => row.metrics.storageDispatches),
    [9, 0, 3, null, null, null]
  );
  assert.deepEqual(overall.metrics.storageDispatches, {
    n: 3,
    total: 12,
    mean: 4,
    p50: 3,
    p95: 9,
    max: 9
  });
  assert.deepEqual(overall.metrics.modelCalls, {
    n: 3,
    total: 4,
    mean: 1.33,
    p50: 1,
    p95: 3,
    max: 3
  });
  assert.equal(byScenario.task.metrics.storageDispatches.mean, 4.5);
  assert.equal(byScenario.legacy.metrics.storageDispatches, undefined);
});

function sample(sample, passed, costDecimal, currency = 'CNY') {
  const requestId = 'attempt-' + sample;
  const providerCalls = [{ requestId, status: 200, usage: { input: 4, output: 1, total: 5 } }];
  const usage = [
    {
      requestId,
      currency,
      costDecimal,
      status: 'succeeded',
      usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 }
    }
  ];
  return {
    id: 'fixture',
    sample,
    passed,
    providerCalls,
    usage,
    reconciliation: reconcileAttempts(providerCalls, usage, 'openai.chat')
  };
}

test('cost per success includes failed tasks and rounds once in the ledger currency', () => {
  const results = [
    sample(1, true, '0.000000000001'),
    sample(2, true, '0.2'),
    sample(3, false, '9007199254740993')
  ];
  const { overall } = summarizeHarnessReport({ results });
  assert.deepEqual(overall.reconciliation, {
    ok: true,
    checked: 3,
    failed: 0,
    attempts: 3,
    matched: 3,
    unknownUsage: 0,
    unpriced: 0
  });
  assert.equal(overall.unknownUsageRate, 0);
  assert.deepEqual(overall.costPerSuccess, {
    currency: 'CNY',
    costDecimal: '4503599627370496.600000000001'
  });
  assert.equal(summarizeHarnessReport({ results: results.slice(2) }).overall.costPerSuccess, null);
});

test('unpriced, conflicting and mixed-currency receipts prevent cost comparison independently of scoring', () => {
  const success = sample(1, true, '0.2');
  const conflict = sample(2, false, '0.1');
  conflict.usage[0].costDecimal = '0.3';
  for (const failed of [sample(2, false, null), conflict, sample(2, false, '0.1', 'USD')]) {
    const { overall, byScenario } = summarizeHarnessReport({
      results: [success, { ...failed, id: 'other' }]
    });
    assert.equal(overall.passed, 1);
    assert.equal(overall.costPerSuccess, null);
    assert.equal(overall.reconciliation.ok, failed !== conflict);
    assert.deepEqual(byScenario.fixture.costPerSuccess, {
      currency: 'CNY',
      costDecimal: '0.200000000000'
    });
  }
});

test('weights unknown usage by physical attempts and never treats an empty trace as zero tokens', () => {
  const failed = sample(2, false, '0.3');
  failed.providerCalls.push({ requestId: 'missing', usage: null });
  failed.reconciliation = reconcileAttempts(failed.providerCalls, failed.usage, 'openai.chat');
  const { overall } = summarizeHarnessReport({ results: [sample(1, true, '0.1'), failed] });
  assert.equal(overall.reconciliation.failed, 1);
  assert.equal(overall.unknownUsageRate, 1 / 3);
  assert.equal(overall.costPerSuccess, null);
  const empty = summarizeHarnessReport({
    results: [
      {
        id: 'empty',
        passed: true,
        providerCalls: [],
        usage: [],
        efficiency: { inputTokens: 0, outputTokens: 0 }
      }
    ]
  });
  assert.equal(empty.overall.unknownUsageRate, null);
  assert.equal(empty.overall.costPerSuccess, null);
  for (const field of ['tokens', 'inputTokens', 'outputTokens'])
    assert.equal(empty.samples[0].metrics[field], null);
});

test('one receipt cannot fund two scenarios', () => {
  const task = sample(1, true, '0.2');
  const { overall, byScenario } = summarizeHarnessReport({
    results: [task, { ...task, id: 'other' }]
  });
  assert.equal(overall.reconciliation.failed, 2);
  assert.equal(overall.costPerSuccess, null);
  assert.equal(byScenario.fixture.costPerSuccess, null);
});

function comparisonReport() {
  return {
    model: 'test',
    protocol: 'openai.chat',
    taskDigest: 'a'.repeat(64),
    requestLimit: 20,
    spendLimitMicros: 1_000_000,
    unassigned: { attempts: 0, receipts: 0 },
    results: ['direct', 'attachment', 'catalog-status'].map((id, i) => ({
      ...sample(i + 1, i < 2, '0.1'),
      id,
      sample: 1,
      elapsedMs: [10, 20, 120][i],
      turns: [{ status: 'succeeded' }],
      tools: i < 2 ? [] : [{ name: 'plugins.search' }, { name: 'agent.search' }]
    }))
  };
}

test('pairs tasks by identity, counts failed work and separates parallel searches from calls', () => {
  const before = comparisonReport();
  const after = comparisonReport();
  after.results.reverse();
  after.results[0].passed = true;
  after.results[0].tools = [
    { name: 'plugins.search', searchRound: 1 },
    { name: 'agent.search', searchRound: 1 }
  ];
  const { overall, equalFamilyPassRate, gained, byFamily } = compareHarnessReports(before, after);
  assert.deepEqual(gained, ['catalog-status#1']);
  assert.equal(equalFamilyPassRate.baseline, 0.5);
  assert.equal(overall.baseline.passRate, 2 / 3);
  assert.equal(overall.baseline.elapsedMsPerSuccess, 75);
  assert.equal(overall.baseline.p95ElapsedMs, 120);
  assert.equal(overall.baseline.tokensPerSuccess, 7.5);
  assert.equal(overall.baseline.meanSearchRounds, null);
  assert.equal(overall.candidate.meanSearchRounds, 1 / 3);
  assert.equal(overall.delta.costPerSuccess.costDecimal, '-0.050000000000');
  assert.deepEqual(overall.candidate.callsBySearchTool, { 'plugins.search': 1, 'agent.search': 1 });
  assert.deepEqual(overall.candidate.callsByCatalogScope, { plugin: 1, agent: 1 });
  assert.deepEqual(overall.baseline.callsByCatalogScope, overall.candidate.callsByCatalogScope);
  for (const metric of ['costPerSuccess', 'tokensPerSuccess', 'elapsedMsPerSuccess'])
    assert.equal(byFamily.catalog.delta[metric], null);
});

test('compares isolated unpriced usage within the request limit without inferring a cost', () => {
  const report = comparisonReport();
  report.inference = 'isolated';
  delete report.spendLimitMicros;
  const compare = (patch = {}) => {
    const run = { ...report, ...patch };
    return compareHarnessReports(run, run);
  };
  assert.throws(() => compare(), /spend limit/);
  for (const row of report.results) {
    Object.assign(row.usage[0], { currency: null, costDecimal: null });
    row.reconciliation = reconcileAttempts(row.providerCalls, row.usage, report.protocol);
  }
  const { pricingVerified, overall } = compare();
  assert.equal(pricingVerified, false);
  assert.equal(overall.baseline.totalTokens, 15);
  assert.equal(overall.candidate.totalCost, null);
  assert.equal(overall.delta.costPerSuccess, null);
  assert.throws(() => compare({ requestLimit: 2 }), /Request limit/);
  for (const patch of [
    { spendLimitMicros: 0 },
    { pricingDigest: 'a'.repeat(64) },
    { inference: undefined }
  ])
    assert.throws(() => compare(patch), /spend limit/);
  report.results[0].usage[0].currency = 'CNY';
  assert.throws(() => compare(), /spend limit/);
});

test('compares one chosen setting and weights cache hits by input tokens', () => {
  const base = { ...comparisonReport(), sessionGuidanceVersion: 1 };
  for (const [i, row] of base.results.entries()) {
    row.turns[0].finalCharacters = 3;
    row.providerCalls[0].reasoningCharacters = i;
    row.efficiency = {
      inputTokens: 4,
      outputTokens: 1,
      cacheReadTokens: i,
      uncachedInputTokens: 4 - i
    };
  }
  const changed = { ...base, sessionGuidanceVersion: 5 };
  assert.throws(() => compareHarnessReports(base, changed), /sessionGuidanceVersion/);
  const { baseline } = compareHarnessReports(base, changed, { vary: 'guidance' }).overall;
  assert.equal(baseline.cacheHitRate, 0.25);
  assert.equal(baseline.uncachedInputTokens, 9);
  assert.equal(baseline.finalCharacters, 9);
  assert.equal(baseline.reasoningCharacters, 3);
  const low = { ...changed, reasoningEffort: 'low' };
  assert.throws(() => compareHarnessReports(base, low, { vary: 'guidance' }), /reasoningEffort/);
  delete low.results[0].efficiency.cacheReadTokens;
  assert.equal(
    compareHarnessReports(changed, low, { vary: 'effort' }).overall.candidate.cacheHitRate,
    null
  );
});

test('rejects partial, synthetic, unmatched or unreconciled runs before comparing efficiency', () => {
  const base = comparisonReport();
  const [first, ...rest] = base.results;
  for (const patch of [
    { inference: 'fixture' },
    { taskDigest: 'b'.repeat(64) },
    { unassigned: { attempts: 1, receipts: 0 } },
    ...[{ id: 'history' }, { sample: 2 }, { usage: [] }].map((row) => ({
      results: [{ ...first, ...row }, ...rest]
    }))
  ])
    assert.throws(() => compareHarnessReports(base, { ...base, ...patch }));
});

function fixtureReport(ids) {
  return {
    ...comparisonReport(),
    inference: 'fixture',
    repeats: 1,
    results: ids.map((id, i) => {
      const row = sample(i + 1, true, '0.1');
      row.providerCalls[0].anatomy = { requestBytes: 50, schemaBytes: 30 };
      return {
        ...row,
        id,
        sample: 1,
        elapsedMs: 10,
        turns: [{ status: 'succeeded' }],
        tools: [],
        fixture: { synthetic: true, requestDigest: 'a'.repeat(64), addedDefinitions: 0 }
      };
    })
  };
}

test('compares only identical synthetic requests and omits simulated charges', () => {
  const before = fixtureReport(
    'control model skill ambiguous blocked scope missing inventory memory creation reuse'.split(' ')
  );
  const after = structuredClone(before);
  const compare = () => compareHarnessReports(before, after, { fixture: true });
  before.results.at(-1).tools.push({ name: 'tools.load', dispatched: true });
  after.results.at(-1).fixture.automatic = true;
  const { overall, byScenario } = compare();
  assert.equal(overall.candidate.totalRequestBytes, 550);
  assert.equal(overall.candidate.totalSchemaBytes, 330);
  assert(!('totalTokens' in overall.candidate || 'totalCost' in overall.candidate));
  assert.equal(byScenario.reuse.delta.toolCalls, -1);
  assert.equal(byScenario.reuse.delta.automaticOperations, 1);
  assert.throws(() => compareHarnessReports(before, after));
  for (const row of after.results) row.fixture.requestDigest = 'b'.repeat(64);
  assert.throws(compare, /requests differ/);
  after.results.pop();
  assert.throws(compare, /complete synthetic/);
});

function detailReport() {
  const report = fixtureReport([
    'read-skill',
    'read-plugin',
    'read-mcp',
    'read-model',
    'read-agent',
    'read-workflow'
  ]);
  for (const { id, tools, fixture } of report.results) {
    fixture.operation = (id === 'read-plugin' ? 'plugins' : id.slice(5)) + '.read';
    tools.push({ name: fixture.operation, dispatched: true, ok: true });
  }
  return report;
}

test('counts the five new detail calls separately and requires dispatch receipts', () => {
  const report = detailReport();
  const { overall, byDomain, newTools } = summarizeResourceReads(report);
  assert.equal(overall.detailReads, 6);
  assert.equal(newTools.detailReads, 5);
  assert.equal(byDomain.agent.toolCalls, 1);
  assert.equal(overall.totalRequestBytes, 300);
  report.results[0].tools[0].dispatched = false;
  assert.throws(() => summarizeResourceReads(report), /detail read receipt/);
});

test('pairs six-domain reads separately from transfer tasks and rejects missing evidence', () => {
  const before = detailReport();
  const after = detailReport();
  const compare = () => compareHarnessReports(before, after, { fixture: true });
  before.results.at(-1).tools.unshift({ name: 'tools.load', dispatched: true });
  after.results.at(-1).fixture.automatic = true;
  after.results.reverse();
  const { overall, byFamily, newTools } = compare();
  assert.equal(overall.candidate.detailReads, 6);
  assert.equal(newTools.baseline.detailReads, 5);
  assert.equal(newTools.delta.toolAttempts, -1);
  assert.equal(byFamily.workflow.delta.automaticOperations, 1);
  assert.equal(byFamily.skill.delta.toolAttempts, 0);
  assert.throws(() => compareHarnessReports(before, after));
  after.results[0].tools = [];
  assert.throws(compare, /detail read receipt/);
  after.results[0].id = 'creation';
  assert.throws(compare, /invalid task sample/);
});

test('natural tasks require the requested records, independent of the discovery route', () => {
  const grade = (id, final, ...tools) =>
    scoreHarnessTask({
      id,
      turns: [{ status: 'succeeded', final }],
      tools: tools.map((row) => ({ ok: true, ...row }))
    });
  const plugin = { kind: 'plugin', name: '友声', status: 'not-installed' };
  const project = { observedProject: true };
  assert(!grade('automation-list', '0'));
  assert(grade('automation-list', '0', { name: 'automation.list', taskCount: 0 }));
  assert(!grade('project-catalog', 'IRIS-406，not-installed', { catalogItems: [plugin] }));
  assert(!grade('project-catalog', 'IRIS-406，ready', project, { catalogItems: [plugin] }));
  assert(!grade('project-catalog', 'IRIS-406，not-installed', { catalogItems: [plugin] }, project));
  assert(
    !grade(
      'project-catalog',
      'IRIS-406，not-installed',
      project,
      { catalogItems: [plugin] },
      { sideEffect: 'idempotent' }
    )
  );
  assert(grade('project-catalog', 'IRIS-406，not-installed', project, { catalogItems: [plugin] }));
});

test('attributes shared and background catalog work once and does not score empty caches', () => {
  const report = comparisonReport();
  const stage = {
    stage: 'rank',
    kinds: ['model'],
    ms: 0.3,
    hits: 1,
    misses: 0,
    postingHits: 1,
    postingMisses: 3
  };
  report.results[0].efficiency = {
    catalogStages: [
      stage,
      { ...stage, hits: 0, misses: 1 },
      { ...stage, kinds: ['model', 'agent'] },
      { stage: 'read', kinds: ['mcp', 'plugin'], context: true, ms: 2 }
    ]
  };
  const { catalog } = summarizeHarnessReport(report).overall;
  assert.equal(catalog.model.tasks, 1);
  assert.equal(catalog.model.snapshotHitRate, 0.5);
  assert.equal(catalog.model.postingHitRate, 0.25);
  assert.equal(catalog.multiple.snapshots, 1);
  assert.equal(catalog.context.snapshotHitRate, null);
  assert.equal(catalog.context.readP95Ms, 2);
  assert.equal(catalog.agent, undefined);
});
