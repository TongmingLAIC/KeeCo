import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CAPABILITY_INDEX_VERSION, createCapabilityIndex } from '@keeco/contracts';
import { routingDeclarations } from './harness-routing-audit.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const budget = { maxTools: 16, maxRouteBytes: 8192, maxBytes: 8192 };
const translations = (entry) =>
  Object.values(entry.translations ?? {})
    .flatMap(({ title, description }) => [title, description])
    .filter(Boolean);

// This static corpus measures declaration coverage, never a live user's grants.
export function routingDocuments(modules = routingDeclarations()) {
  return modules.flatMap((module) => {
    const owner = module.id;
    const tags = [...new Set(Object.values(module.tags ?? {}).flat())];
    const ownerTitles = [
      ...new Set(
        [
          module.displayName,
          ...Object.values(module.translations ?? {}).map((t) => t.title)
        ].filter(Boolean)
      )
    ];
    const operations = module.capabilities.filter((op) => op.kind === 'session');
    if (!operations.length) return [];
    return [
      {
        kind: 'plugin',
        name: owner,
        owner,
        title: module.displayName,
        description: module.summary,
        tags,
        keywords: translations(module)
      },
      ...operations.map((op) => {
        const actions = (module.publicActions ?? []).filter(
          (a) => a.id === op.id || a.implementations?.includes(op.id)
        );
        const title = actions[0]?.translations?.['zh-CN']?.title ?? op.title;
        const keywords = [...new Set([op.title, ...actions.flatMap(translations)])].filter(
          (text) => text && text !== title && text !== op.id && text !== op.description
        );
        return {
          name: op.id,
          owner,
          title,
          ownerTitles,
          description: op.description ?? op.title,
          parameters: op.input ?? {},
          keywords,
          tags,
          groups: (module.capabilityGroups ?? [])
            .filter((g) => g.capabilities.includes(op.id))
            .map((g) => ({
              id: g.id,
              title: g.title,
              summary: g.summary ?? '',
              translations: g.translations
            }))
        };
      })
    ];
  });
}

function validateRows(rows, index) {
  const known = new Set(index.cards.map((card) => card.name));
  const seen = new Set(),
    targets = new Set();
  for (const { expected, zh, en } of rows) {
    assert(
      expected === null || (known.has(expected) && !targets.has(expected)),
      'Unknown or repeated operation'
    );
    if (expected !== null) targets.add(expected);
    for (const query of [zh, en]) {
      assert(typeof query === 'string');
      const key = query
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, '');
      assert(key && !seen.has(key), 'Empty or duplicated query');
      seen.add(key);
    }
    assert(/\p{Script=Han}/u.test(zh) && /[a-z]/iu.test(en), 'Both languages required');
  }
  return known;
}

function pair({ expected, zh, en }) {
  return [
    { expected, language: 'zh', query: zh },
    { expected, language: 'en', query: en }
  ];
}

function partition(rows, index) {
  validateRows(rows, index);
  // Keep translations of the same operation together across the split.
  const groups = rows.map(({ expected, zh, en }) => ({
    expected,
    zh,
    en,
    order: hash(['routing-v1', expected ?? zh])
  }));
  const calibration = [],
    holdout = [];
  for (const positive of [true, false]) {
    const ordered = groups
      .filter((g) => (g.expected !== null) === positive)
      .sort((a, b) => a.order.localeCompare(b.order));
    assert(
      ordered.length % 2 === 0 && (!positive || ordered.length > 0),
      'Split requires paired operations and an even number of abstention cases'
    );
    ordered.forEach((row, i) => (i % 2 === 0 ? calibration : holdout).push(...pair(row)));
  }
  return { calibration, holdout };
}

function measure(index, rows, config, rawOperations) {
  return rows.map(({ expected, language, query }) => {
    const route = index.route(query, config);
    const rank =
      rawOperations && expected !== null
        ? index
            .rank(query)
            .filter((r) => rawOperations.has(r.name))
            .findIndex((r) => r.name === expected)
        : undefined;
    return {
      expected,
      language,
      rank,
      score: route.score,
      share: route.ownerShare,
      selected: route.selected,
      reason: route.reason
    };
  });
}

function metrics(rows, minScore = 0, minOwnerShare = 0) {
  let hits = 0,
    firstHits = 0,
    wrongStarts = 0,
    abstentions = 0,
    positive = 0,
    wrongBytes = 0,
    falseStarts = 0;
  for (const row of rows) {
    const selected = row.score >= minScore && row.share >= minOwnerShare ? row.selected : [];
    if (!selected.length) abstentions++;
    if (row.expected === null) {
      if (selected.length) falseStarts++;
    } else {
      positive++;
      if (selected[0]?.name === row.expected) firstHits++;
      if (selected.some((s) => s.name === row.expected)) hits++;
      else if (selected.length) wrongStarts++;
    }
    for (const { name, bytes } of selected) if (name !== row.expected) wrongBytes += bytes;
  }
  return {
    queries: rows.length,
    positive,
    hits,
    firstHits,
    wrongStarts,
    hitRate: hits / positive,
    meanWrongBytes: wrongBytes / rows.length,
    abstentionRate: abstentions / rows.length,
    falseStarts
  };
}

function tune(index, rows) {
  const candidates = [];
  for (const topK of [5, 3, 2]) {
    const results = measure(index, rows, { ...budget, topK, minScore: 0, minOwnerShare: 0.5 });
    const thresholds = new Set(results.map((r) => r.score).filter((score) => score > 0));
    // Abstaining on every query remains an option if all candidates misroute controls.
    thresholds.add(Math.max(0, ...thresholds) + 1);
    for (const minScore of thresholds) {
      for (const minOwnerShare of [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1]) {
        const stats = metrics(results, minScore, minOwnerShare);
        if (!stats.falseStarts && stats.meanWrongBytes <= 4096)
          candidates.push({ config: { ...budget, topK, minScore, minOwnerShare }, stats });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      b.stats.hits - a.stats.hits ||
      b.stats.firstHits - a.stats.firstHits ||
      a.stats.wrongStarts - b.stats.wrongStarts ||
      a.stats.meanWrongBytes - b.stats.meanWrongBytes ||
      b.config.minOwnerShare - a.config.minOwnerShare ||
      b.config.minScore - a.config.minScore
  );
  return candidates[0];
}

function prepare(rows, documents) {
  const index = createCapabilityIndex(documents);
  const { calibration, holdout } = partition(rows, index);
  const frozen = {
    version: CAPABILITY_INDEX_VERSION,
    indexDigest: hash(documents),
    calibrationDigest: hash(calibration),
    holdoutDigest: hash(holdout),
    ...tune(index, calibration)
  };
  return { frozen, index, holdout };
}

export function calibrate(rows, documents = routingDocuments()) {
  return { frozen: prepare(rows, documents).frozen, rows };
}

// A separately authored evaluation corpus must not be partitioned a second time.
export function calibrateSet(rows, documents = routingDocuments()) {
  const index = createCapabilityIndex(documents);
  validateRows(rows, index);
  assert(
    rows.some((r) => r.expected === null) && rows.some((r) => r.expected !== null),
    'Calibration requires both operations and controls'
  );
  const calibration = rows.flatMap(pair);
  return {
    frozen: {
      version: CAPABILITY_INDEX_VERSION,
      indexDigest: hash(documents),
      calibrationDigest: hash(calibration),
      ...tune(index, calibration)
    },
    rows
  };
}

export function scoreSet(
  { frozen, rows },
  blindRows,
  previous = [],
  documents = routingDocuments()
) {
  assert.deepEqual(
    frozen,
    calibrateSet(rows, documents).frozen,
    'Changed corpus, sample or calibration'
  );
  assert(
    blindRows.some((r) => r.expected === null),
    'Blind scoring requires controls'
  );
  return reportBlind(createCapabilityIndex(documents), frozen, blindRows, [...previous, ...rows]);
}

function verify({ frozen, rows }, documents) {
  const prepared = prepare(rows, documents);
  assert.deepEqual(frozen, prepared.frozen, 'Changed corpus, sample or calibration');
  return prepared;
}

export function evaluate({ frozen, rows }, documents = routingDocuments()) {
  const { index, holdout } = verify({ frozen, rows }, documents);
  return report(index, frozen, measure(index, holdout, frozen.config), 'holdout');
}

export function evaluateBlind(record, blindRows, documents = routingDocuments()) {
  const { index } = verify(record, documents);
  return reportBlind(index, record.frozen, blindRows, record.rows);
}

// The caller supplies a frozen baseline for comparisons with a different index version.
export function reportBlind(index, frozen, blindRows, previous = []) {
  const operations = validateRows([...previous, ...blindRows], index);
  assert(
    blindRows.some((r) => r.expected !== null),
    'Blind scoring requires positive cases'
  );
  const results = measure(index, blindRows.flatMap(pair), frozen.config, operations);
  return { ...report(index, frozen, results, 'blind'), blindDigest: hash(blindRows) };
}

function report(index, frozen, results, split) {
  function summarize(measured) {
    const stats = metrics(measured);
    if (split !== 'blind') return stats;
    const top1 = measured.filter((r) => r.rank === 0).length;
    const top5 = measured.filter((r) => r.rank >= 0 && r.rank < 5).length;
    return {
      ...stats,
      raw: { top1, top5, top1Rate: top1 / stats.positive, top5Rate: top5 / stats.positive }
    };
  }
  const overall = summarize(results);
  const owners = new Set(
    index.cards
      .filter((card) => results.some((r) => r.expected === card.name))
      .map((card) => card.owner)
  );
  return {
    frozen,
    operations: index.cards.length,
    modules: index.modules.length,
    coveredModules: owners.size,
    [split]: overall,
    meetsOfflineTargets:
      overall.queries > overall.positive &&
      overall.hitRate >= 0.8 &&
      overall.meanWrongBytes <= 4096 &&
      overall.falseStarts === 0,
    byLanguage: Object.fromEntries(
      ['zh', 'en'].map((language) => [
        language,
        summarize(results.filter((r) => r.language === language))
      ])
    ),
    misses: results
      .filter((r) =>
        r.expected !== null ? !r.selected.some((s) => s.name === r.expected) : r.selected.length
      )
      .map(({ language, expected, selected, reason }) => ({
        language,
        expected,
        selected: selected.map((s) => s.name),
        reason
      })),
    qualityGate: 'not_evaluated'
  };
}

if (import.meta.main) {
  const command = process.argv[2];
  assert(
    process.argv.length === 3 &&
      ['--calibrate', '--score', '--blind-score', '--calibrate-set', '--score-set'].includes(
        command
      )
  );
  const input = JSON.parse(readFileSync(0, 'utf8'));
  let output;
  const dataset = (name) =>
    JSON.parse(
      readFileSync(new URL('./harness-routing.' + name + '.json', import.meta.url), 'utf8')
    );
  if (command === '--calibrate-set') output = calibrateSet(input);
  else if (command === '--score-set') {
    output = scoreSet(input, dataset('v3-blind'), [...dataset('sample'), ...dataset('blind')]);
  } else if (command === '--blind-score') {
    output = evaluateBlind(input, dataset('blind'));
  } else output = command === '--calibrate' ? calibrate(input) : evaluate(input);
  console.log(JSON.stringify(output, null, 2));
}
