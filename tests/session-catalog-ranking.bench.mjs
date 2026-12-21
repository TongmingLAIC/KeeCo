import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import * as contracts from '@keeco/contracts';
import { probes } from './fixtures/session-catalog-queries.mjs';
import { globSync, readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const all = globSync([
  'packages/plugins/src/modules/*/keeco.yaml',
  'packages/plugins/src/modules/system/*/*/keeco.yaml'
])
  .sort()
  .flatMap((f) => parseAllDocuments(readFileSync(f, 'utf8')).map((d) => d.toJS()))
  .filter((d) => d.metadata?.title && d.metadata?.description);
const rows = all.map(({ metadata: m, kind }) => ({
  kind: kind.toLowerCase(),
  name: m.title,
  id: m.name,
  description: m.description,
  keywords: [
    ...(Array.isArray(m.tags) ? m.tags.map((t) => t['zh-CN']) : (m.tags?.['zh-CN'] ?? [])),
    m.i18n?.en?.title,
    m.i18n?.en?.description
  ].filter((s) => typeof s === 'string')
}));

// Compare the same repository declarations before including synthetic assets for the other domains.
const extra = [
  [
    'agent',
    'claims',
    '理赔审核员',
    '检查索赔凭据与事故说明',
    ['理赔审核员', '核实索赔凭据', '能委托谁处理保险赔付？']
  ],
  [
    'agent',
    'coach',
    '表达教练',
    '模拟面试并点评答题思路',
    ['表达教练', '模拟面试', '陪我练练求职时怎么回答问题']
  ],
  [
    'workflow',
    'dispatch',
    '仓库发货',
    '库存检查、面单打印和物流跟踪',
    ['仓库发货', '打印面单', '打包出库后跟踪物流']
  ],
  [
    'workflow',
    'onboard',
    '入职流程',
    '创建员工档案并通知主管',
    ['入职流程', '主管通知', '给新同事办手续并建档']
  ],
  [
    'mcp',
    'observability',
    'Telemetry bridge',
    'Trace latency and error rates',
    ['Telemetry bridge', 'trace latency', 'find slow requests']
  ],
  [
    'mcp',
    'supply',
    'Carrier Connect',
    'Check parcel tracking codes',
    ['Carrier Connect', 'parcel tracking', 'where is my package']
  ],
  [
    'model',
    'raster',
    'Iris 12B',
    'vision image reasoning 32768',
    ['Iris 12B', 'vision 32768', '可以理解照片的模型']
  ],
  [
    'model',
    'dense',
    'Nebula V2',
    'embedding multilingual vectors',
    ['Nebula V2', 'multilingual vectors', '把文本编码成稠密向量']
  ]
];
const cases = Object.entries(probes).flatMap(([id, queries]) => {
  const found = rows.filter((r) => r.id === id);
  assert.equal(found.length, 1, id);
  return queries.map((query) => ({ kind: found[0].kind, id, query }));
});
const expanded = rows.concat(
  extra.map(([kind, id, name, description]) => ({ kind, id, name, description }))
);
const combined = cases.concat(
  extra.flatMap(([kind, id, , , queries]) => queries.map((query) => ({ kind, id, query })))
);
const p95 = (values) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
function measure(corpus, queries, options) {
  const rank = contracts.createSessionCatalogRanker?.(options) ?? contracts.rankSessionCatalog;
  const results = queries.map(({ kind, id }) => ({ kind, id, times: [] }));
  for (let step = 0; step < 31; step++) {
    for (let j = 0; j < queries.length; j++) {
      const i = (j + step) % queries.length;
      const { query, id } = queries[i];
      const start = performance.now();
      const page = rank(corpus, query, 'reader', 5).rows.slice(0, 5);
      const ms = performance.now() - start;
      const position = page.findIndex((row) => row.id === id && row.kind === queries[i].kind) + 1;
      if (!step) results[i].position = position;
      else {
        assert.equal(position, results[i].position);
        results[i].times.push(ms);
      }
    }
  }
  const metrics = (entries) => ({
    n: entries.length,
    recall5: entries.filter((e) => e.position).length / entries.length,
    top1: entries.filter((e) => e.position === 1).length / entries.length,
    p95ms: p95(entries.flatMap((e) => e.times))
  });
  const group = (field) =>
    Object.fromEntries(
      Object.entries(Object.groupBy(results, (e) => e[field])).map(([k, v]) => [k, metrics(v)])
    );
  return {
    rows: corpus.length,
    overall: metrics(results),
    byKind: group('kind'),
    byResource: group('id'),
    positions: results.map((e) => e.position),
    cache: rank.stats?.()
  };
}

function scale(n) {
  const data = Array.from({ length: n }, (_, i) => ({
    kind: 'plugin',
    id: String(i),
    name: 'Package ' + i,
    description: 'Shared content ' + i
  }));
  const rank = contracts.createSessionCatalogRanker?.() ?? contracts.rankSessionCatalog;
  const times = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    const page = rank(data, 'shared absent', 'reader', 5).rows.slice(0, 5);
    times.push(performance.now() - start);
    assert.equal(page.length, 5);
  }
  return { n, firstMs: times[0], p95ms: p95(times.slice(1)), cache: rank.stats?.() };
}

function contractData(n) {
  const kinds = ['agent', 'skill', 'mcp', 'workflow', 'plugin', 'model'];
  const rows = Array.from({ length: n }, (_, i) => ({
    kind: kinds[i % kinds.length],
    id: String(i),
    name: 'Unit ' + i,
    description: 'Export project ' + i
  }));
  const typed = rows.map((row, i) => ({
    ...row,
    contracts: [
      {
        operation: 'export',
        objects: ['project ' + i],
        inputs: ['projectId'],
        outputs: ['csv'],
        constraints: ['local']
      },
      { operation: 'delete', objects: ['project ' + i], inputs: ['projectId'], readOnly: false }
    ]
  }));
  return { rows, typed };
}

// Alternate the order to include both cold starts without warming just one path.
function contractScale(n) {
  const { rows, typed } = contractData(n);
  const paths = [rows, typed].map((data) => ({
    data,
    rank: contracts.createSessionCatalogRanker(),
    times: []
  }));
  for (let i = 0; i < 21; i++) {
    let expected;
    for (const { data, rank, times } of i % 2 ? paths.toReversed() : paths) {
      const start = performance.now();
      const result = rank(data, 'export project to CSV', 'scale', 5);
      times.push(performance.now() - start);
      const ids = result.rows.map((row) => row.id);
      assert.equal(ids.length, 5);
      expected ??= ids;
      assert.deepEqual(ids, expected);
    }
  }
  return {
    n,
    paths: paths.map(({ rank, times }, i) => ({
      operationsPerRow: i * 2,
      firstMs: times[0],
      p95ms: p95(times.slice(1)),
      indexBytes: rank.stats().bytes
    }))
  };
}

function contractUpdates(n) {
  const maxBytes = 4 * 1024 * 1024;
  const query = 'export project to CSV';
  const uncached = contracts.createSessionCatalogRanker({ maxBytes: 0 });
  const scenarios = [
    { name: 'single', edits: 1 },
    { name: 'batch', edits: n / 10 },
    { name: 'all', edits: n },
    { name: 'reorder', edits: 0 },
    { name: 'volatile', edits: n / 5, volatile: true }
  ];
  return scenarios.map(({ name, edits, volatile }) => {
    const { typed } = contractData(n);
    const rank = contracts.createSessionCatalogRanker({ maxBytes });
    if (volatile) for (let i = 0; i < edits; i++) typed[i].contracts[0].volatile = true;
    rank(typed, query, 'scope', 5);
    const before = rank.stats();
    let peakBytes = before.bytes;
    const times = [];
    for (let round = 0; round < 20; round++) {
      if (!edits) typed.reverse();
      for (let i = 0; i < edits; i++) {
        const outputs = typed[i].contracts[0].outputs;
        outputs[0] = outputs[0] === 'csv' ? 'xml' : 'csv';
      }
      const start = performance.now();
      const page = rank(typed, query, 'scope', 5);
      times.push(performance.now() - start);
      assert.deepEqual(page, uncached(typed, query, 'scope', 5));
      peakBytes = Math.max(peakBytes, rank.stats().bytes);
    }
    assert(peakBytes <= maxBytes);
    const after = rank.stats();
    const delta = (key) => (key in before ? after[key] - before[key] : null);
    const bypasses = delta('contractBypasses');
    return {
      name,
      n,
      edits,
      rounds: times.length,
      p95ms: p95(times),
      maxBytes,
      peakBytes,
      contractBytes: after.contractBytes ?? null,
      hits: delta('contractHits'),
      misses: delta('contractMisses'),
      bypasses,
      bypassRate: bypasses === null ? null : bypasses / (n * times.length),
      evictions: delta('evictions')
    };
  });
}

function pressure(maxBytes) {
  const policies = [
    { maxBytes: 0 },
    { maxBytes, eviction: 'lru' },
    { maxBytes, eviction: 'cost' }
  ].map((options) => ({
    options,
    rank: contracts.createSessionCatalogRanker(options),
    times: [],
    peak: 0
  }));
  for (let i = 0; i < 1200; i++) {
    // Recurrent searches interrupted by bursts of distinct scopes, followed by a change in hot set.
    const scope = String(i % 12 < 7 ? Math.floor(i / 600) * 3 + (i % 3) : i + 10);
    const { query } = combined[(i * 13 + Math.floor(i / 60)) % combined.length];
    let expected;
    for (let j = 0; j < policies.length; j++) {
      const p = policies[(i + j) % policies.length];
      const start = performance.now();
      const page = p.rank(expanded, query, scope, 5);
      p.times.push(performance.now() - start);
      expected ??= page;
      assert.deepEqual(page, expected);
      p.peak = Math.max(p.peak, p.rank.stats().bytes);
      assert(p.peak <= p.options.maxBytes);
    }
  }
  return policies.map(({ options, rank, times, peak }) => ({
    options,
    peak,
    totalMs: times.reduce((a, b) => a + b, 0),
    p95ms: p95(times),
    cache: rank.stats()
  }));
}
const declared = measure(rows, cases);
const report = { node: process.version, declared, scaling: [100, 500, 1500].map(scale) };
if (contracts.createSessionCatalogRanker) {
  report.contractScaling = [100, 500, 1500].map(contractScale);
  report.contractUpdates = contractUpdates(1500);
  report.disabled = measure(rows, cases, { maxBytes: 0 });
  assert.deepEqual(declared.positions, report.disabled.positions);
  report.sixDomains = measure(expanded, combined);
  report.pressure = pressure(512 * 1024);
  report.defaultBudget = pressure(4 * 1024 * 1024);
}
console.log(JSON.stringify(report, null, 2));
