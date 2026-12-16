import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRunTools, summarizeHarnessReport } from './harness-efficiency-summary.mjs';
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
