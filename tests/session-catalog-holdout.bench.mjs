import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseAllDocuments } from 'yaml';
import {
  cases as mixedCases,
  resources as mixedResources
} from './fixtures/session-catalog-holdout.mjs';
import { cases as naturalCases } from './fixtures/session-catalog-natural.mjs';
import * as contractsFixture from './fixtures/session-catalog-contracts.mjs';
import * as transferFixture from './fixtures/session-catalog-contract-transfer.mjs';
import * as confidence from './fixtures/session-catalog-confidence.mjs';
import { probes } from './fixtures/session-catalog-queries.mjs';

const flags = process.argv.slice(2);
assert(
  flags.every((flag) =>
    ['--validate', '--natural', '--confidence', '--contracts', '--transfer', '--cold'].includes(
      flag
    )
  )
);
const natural = flags.includes('--natural');
const transfer = flags.includes('--transfer');
const typed = flags.includes('--contracts') || transfer;
assert(!(transfer && flags.includes('--contracts')));
const neighbors = flags.includes('--confidence') || typed;
assert(!(typed && flags.includes('--confidence')));
const fixture = transfer ? transferFixture : typed ? contractsFixture : confidence;
assert(!(natural && neighbors));
const cases = neighbors ? fixture.cases : natural ? naturalCases : mixedCases;
const resources = neighbors ? mixedResources.concat(fixture.resources) : mixedResources;
const domains = ['plugin', 'skill', 'agent', 'mcp', 'workflow', 'model'];
const declarations = globSync([
  'packages/plugins/src/modules/*/keeco.yaml',
  'packages/plugins/src/modules/system/*/*/keeco.yaml'
])
  .sort()
  .flatMap((path) => parseAllDocuments(readFileSync(path, 'utf8')).map((doc) => doc.toJS()))
  .filter((row) => row.metadata?.title && row.metadata.description)
  .map(({ kind, metadata: m }) => ({
    kind: kind.toLowerCase(),
    id: m.name,
    name: m.title,
    description: m.description,
    keywords: [
      ...(Array.isArray(m.tags) ? m.tags.map((t) => t['zh-CN']) : (m.tags?.['zh-CN'] ?? [])),
      m.i18n?.en?.title,
      m.i18n?.en?.description
    ].filter((text) => typeof text === 'string')
  }));
const corpus = declarations.concat(resources);
const scoped = Object.groupBy(corpus, (row) => row.kind);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positives = cases.filter((row) => row.id);
const used = new Set([
  ...Object.keys(probes),
  'claims',
  'coach',
  'dispatch',
  'onboard',
  'observability',
  'supply',
  'raster',
  'dense'
]);
const titles = (row) => [row.name, ...row.keywords].map((text) => text.toLowerCase());
assert.equal(cases.length, natural ? 72 : 96);
assert.equal(positives.length, natural || neighbors ? 48 : 72);
if (natural || neighbors) {
  const normalized = (q) =>
    q
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
  const previous = mixedCases.concat(
    neighbors ? naturalCases : [],
    typed ? confidence.cases : [],
    transfer ? contractsFixture.cases : []
  );
  const seen = new Set(
    [...previous.flatMap((r) => [r.query, r.retry]), ...Object.values(probes).flat()]
      .filter(Boolean)
      .map(normalized)
  );
  for (const q of cases.flatMap((r) => [r.query, r.retry]).filter(Boolean)) {
    const text = normalized(q);
    assert(text.length && !seen.has(text));
    seen.add(text);
  }
  const repeated = positives.flatMap((c) =>
    previous.filter((r) => r.id === c.id && r.kind === c.kind)
  );
  assert.equal(repeated.length, neighbors ? 0 : 8);
  assert(repeated.every((r) => r.style === 'name'));
}
assert.equal(new Set(positives.map((row) => row.kind + '/' + row.id)).size, positives.length);
assert.equal(new Set(cases.map((row) => row.query)).size, cases.length);
for (const kind of domains) {
  assert(scoped[kind].length > 12);
  for (const language of ['zh', 'en']) {
    const subset = cases.filter((row) => row.kind === kind && row.language === language);
    if (typed) {
      for (const style of ['natural', 'negative']) {
        assert.deepEqual(
          subset
            .filter((r) => r.style === style)
            .map((r) => r.facet)
            .sort(),
          ['constraint', 'io', 'object', 'operation']
        );
      }
    }
    assert.deepEqual(
      subset.map((row) => row.style),
      neighbors
        ? [
            'natural',
            'natural',
            'natural',
            'natural',
            'negative',
            'negative',
            'negative',
            'negative'
          ]
        : natural
          ? ['natural', 'natural', 'natural', 'natural', 'negative', 'negative']
          : ['name', 'terms', 'terms', 'natural', 'natural', 'natural', 'negative', 'negative']
    );
  }
}
for (const { kind, id, query, retry, language, style } of cases) {
  assert.equal(/\p{Script=Han}/u.test(query), language === 'zh');
  assert(query.trim() && query.length <= 120);
  if (style === 'negative') {
    assert.equal(id, null);
    assert.equal(retry, undefined);
    continue;
  }
  assert(!used.has(id));
  assert(retry?.trim() && retry !== query);
  const targets = scoped[kind].filter((row) => row.id === id);
  assert.equal(targets.length, 1);
  if (style === 'name') assert(titles(targets[0]).includes(query.toLowerCase()));
  else assert(!query.toLowerCase().includes(targets[0].name.toLowerCase()));
}

const counts = (rows, key) =>
  Object.fromEntries(
    Object.entries(Object.groupBy(rows, (row) => row[key])).map(([k, group]) => [k, group.length])
  );
const summary = {
  cases: cases.length,
  positives: positives.length,
  negatives: cases.length - positives.length,
  byDomain: counts(cases, 'kind'),
  byLanguage: counts(cases, 'language'),
  byStyle: counts(cases, 'style'),
  declarations: declarations.length,
  syntheticResources: resources.length,
  declarationTargets: positives.filter((c) =>
    declarations.some((d) => d.kind === c.kind && d.id === c.id)
  ).length,
  corpusByDomain: counts(corpus, 'kind'),
  fixtureSha256: hash({ cases, resources }),
  corpusSha256: hash(corpus),
  sha256: hash({ cases, corpus })
};

const p95 = (values) =>
  values.length ? values.toSorted((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1] : null;
const counters = ['hits', 'misses', 'postingHits', 'postingMisses'];
function metrics(rows) {
  const positive = rows.filter((r) => r.id);
  const negative = rows.filter((r) => !r.id);
  const count = (test) => positive.filter(test).length;
  const rate = (n) => (positive.length ? n / positive.length : null);
  const falsePositives = negative.filter((r) => !r.empty).length;
  const answered = rows.filter((r) => !r.empty).length;
  const firstCorrect = count((r) => r.position === 1);
  return {
    positives: positive.length,
    negatives: negative.length,
    top1: rate(firstCorrect),
    recall5: rate(count((r) => r.position > 0)),
    answered,
    top1WhenAnswered: answered ? firstCorrect / answered : null,
    correctOrAbstained: (firstCorrect + negative.length - falsePositives) / rows.length,
    missedPositives: count((r) => r.empty),
    falsePositives,
    literalFalsePositives: negative.filter((r) => !r.empty && r.literal).length,
    falsePositiveRate: negative.length ? falsePositives / negative.length : null,
    cache: Object.fromEntries(
      counters.map((key) => [key, rows.reduce((total, row) => total + row.cache[key], 0)])
    ),
    p95ms: p95(rows.flatMap((r) => r.firstMs)),
    simulated: {
      completed: count((r) => r.completed),
      completionRate: rate(count((r) => r.completed)),
      meanSearchRounds: rate(positive.length + count((r) => !r.position)),
      p95ms: p95(positive.flatMap((r) => r.totalMs))
    }
  };
}

function coldStarts(contracts) {
  const rows = [];
  const summarize = (times) => ({
    meanMs: times.reduce((n, x) => n + x, 0) / times.length,
    p95ms: p95(times)
  });
  for (const scope of ['singleDomain', 'mixed']) {
    const times = [[], [], []];
    let peakBytes = 0;
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < cases.length; i++) {
        const { kind, query } = cases[(i + round) % cases.length];
        const items = scope === 'mixed' ? corpus : scoped[kind];
        const rank = contracts.createSessionCatalogRanker();
        let expected;
        for (const sample of times) {
          const start = performance.now();
          const result = rank(items, query, scope, 5);
          const ms = performance.now() - start;
          if (round) sample.push(ms);
          expected ??= result;
          assert.deepEqual(result, expected);
          peakBytes = Math.max(peakBytes, rank.stats().bytes);
        }
      }
    }
    const [first, second, third] = times.map(summarize);
    rows.push({ scope, samples: times[0].length, first, second, third, peakBytes });
  }
  return rows;
}

function measure(contracts, singleDomain) {
  const rank = contracts.createSessionCatalogRanker?.() ?? contracts.rankSessionCatalog;
  const samples = cases.map((row) => ({
    ...row,
    firstMs: [],
    totalMs: [],
    cache: Object.fromEntries(counters.map((key) => [key, 0]))
  }));
  for (let round = 0; round <= 30; round++) {
    for (let i = 0; i < samples.length; i++) {
      const row = samples[(i + round) % samples.length];
      const items = singleDomain ? scoped[row.kind] : corpus;
      const scope = singleDomain ? row.kind : 'all';
      const lookup = (query) => {
        const start = performance.now();
        const ranked = rank(items, query, scope, 5);
        const page = ranked.rows.slice(0, 5);
        return {
          ms: performance.now() - start,
          empty: !page.length,
          literal: ranked.match === 'all',
          position: page.findIndex((r) => r.kind === row.kind && r.id === row.id) + 1
        };
      };
      const before = rank.stats?.();
      const first = lookup(row.query);
      // An oracle recognizes a relevant result anywhere in the first five.
      // Only missed positives get one prewritten retry, including total failures.
      const retry = row.id && !first.position ? lookup(row.retry) : null;
      if (before) {
        const after = rank.stats();
        for (const key of counters) row.cache[key] += after[key] - before[key];
      }
      const completed = Boolean(first.position || retry?.position);
      if (!round) {
        Object.assign(row, {
          position: first.position,
          empty: first.empty,
          literal: first.literal,
          completed
        });
      } else {
        assert.equal(first.position, row.position);
        assert.equal(first.empty, row.empty);
        assert.equal(first.literal, row.literal);
        assert.equal(completed, row.completed);
        row.firstMs.push(first.ms);
        row.totalMs.push(first.ms + (retry?.ms ?? 0));
      }
    }
  }
  const group = (key) =>
    Object.fromEntries(
      Object.entries(Object.groupBy(samples, (row) => row[key])).map(([k, rows]) => [
        k,
        metrics(rows)
      ])
    );
  return {
    overall: metrics(samples),
    cache: rank.stats?.(),
    byDomain: group('kind'),
    byLanguage: group('language'),
    ...(typed ? { byFacet: group('facet') } : {}),
    byStyle: group('style')
  };
}

if (flags.includes('--validate')) console.log(JSON.stringify(summary, null, 2));
else {
  const contracts = await import('@keeco/contracts');
  console.log(
    JSON.stringify(
      {
        node: process.version,
        protocol:
          'Offline retrieval only. First page of 5, any nonempty negative is a false positive. Simulated positive tasks allow one fixed rewrite on a gold-label miss. P95 measures ranking time over 30 warm rounds. No model or tool execution.',
        summary,
        ...(flags.includes('--cold') ? { coldStarts: coldStarts(contracts) } : {}),
        singleDomain: measure(contracts, true),
        mixed: measure(contracts, false)
      },
      null,
      2
    )
  );
}
