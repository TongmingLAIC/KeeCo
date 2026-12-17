import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapabilityIndex } from '@keeco/contracts';
import {
  calibrate,
  calibrateSet,
  evaluate,
  evaluateBlind,
  reportBlind,
  routingDocuments,
  scoreSet
} from './harness-routing.mjs';

const modules = ['alpha', 'bravo', 'charlie', 'delta'].map((id, i) => ({
  id,
  displayName: id,
  summary: '',
  tags: { en: ['samples'] },
  capabilities: [
    { id: id + '.run', kind: 'session', title: id, description: '', input: { type: 'object' } }
  ],
  publicActions: [
    {
      id: 'show',
      implementations: [id + '.run'],
      translations: {
        en: { title: 'operation' + i },
        'zh-CN': { title: '用途' + i }
      }
    }
  ],
  capabilityGroups: [{ id: 'work', title: '演示', capabilities: [id + '.run'] }]
}));
const documents = routingDocuments(modules);
const rows = modules.map(({ id }, i) => ({
  expected: id + '.run',
  zh: '用途' + i,
  en: 'operation' + i
}));

test('dedicated calibration uses all rows and checks both earlier targets and controls before scoring', () => {
  const control = { expected: null, zh: '谢谢', en: 'Thanks' };
  const input = calibrateSet([rows[0], control], documents);
  assert.equal(input.frozen.stats.queries, 4);
  assert.throws(() => calibrateSet([rows[0]], documents));
  const next = [rows[1], { expected: null, zh: '下一步', en: 'Next' }];
  const result = scoreSet(input, next, [rows[2]], documents);
  assert.equal(result.blind.firstHits, 2);
  assert.equal(result.blind.wrongStarts, 0);
  assert.equal(result.blind.falseStarts, 0);
  assert.equal(result.qualityGate, 'not_evaluated');
  assert.throws(() => scoreSet(input, [rows[1]], [], documents));
  assert.throws(() => scoreSet(input, next, [rows[1]], documents));
  assert.throws(() => scoreSet(input, [...next, control], [], documents));
  input.frozen.config.topK++;
  assert.throws(() => scoreSet(input, next, [], documents));
});

test('a new manifest supplies both languages, owners, grouping and the actual definition bytes', () => {
  const index = createCapabilityIndex(documents);
  const card = index.cards[0];
  assert.deepEqual(card.groups, ['work']);
  assert.equal(
    card.bytes,
    Buffer.byteLength(
      JSON.stringify({ name: 'alpha.run', description: '', parameters: { type: 'object' } })
    )
  );
  assert.equal(index.rank('operation3')[0].owner, 'delta');
  assert.equal(index.rank('用途3')[0].owner, 'delta');
  assert.equal(index.modules.length, 4);
});

test('calibration is order independent and rejects duplicate queries and mislabeled cases', () => {
  assert.deepEqual(
    calibrate(rows, documents).frozen,
    calibrate(rows.toReversed(), documents).frozen
  );
  for (const patch of [
    { expected: 'absent' },
    { expected: rows[0].expected },
    { en: rows[0].en + '!' },
    { zh: '' }
  ])
    assert.throws(() => calibrate([...rows.slice(0, 3), { ...rows[3], ...patch }], documents));
  assert.throws(() => calibrate([], documents));
});

test('scoring requires an unchanged index, control queries, held-out examples and thresholds', () => {
  const input = calibrate(
    [
      ...rows,
      { expected: null, zh: '继续', en: 'Continue' },
      { expected: null, zh: '好的', en: 'OK' }
    ],
    documents
  );
  const report = evaluate(input, documents);
  assert.equal(report.holdout.queries, 6);
  assert.equal(report.holdout.positive, 4);
  assert.equal(report.coveredModules, 2);
  assert.equal(report.holdout.falseStarts, 0);
  assert.equal(report.byLanguage.zh.queries, 3);
  assert.equal(report.byLanguage.en.queries, 3);
  assert.equal(report.qualityGate, 'not_evaluated');
  for (const row of input.rows) {
    const record = structuredClone(input);
    record.rows[input.rows.indexOf(row)].en += ' now';
    assert.throws(() => evaluate(record, documents));
  }
  assert.throws(() => evaluate(input, documents.slice(1)));
  input.frozen.config.minScore++;
  assert.throws(() => evaluate(input, documents));
});

test('a complete miss never qualifies by abstaining cheaply', () => {
  const noMatch = rows.map(({ expected }, i) => ({
    expected,
    zh: '无关甲乙丙丁'[i] + '啊',
    en: ['zzz', 'yyy', 'xxx', 'vvv'][i]
  }));
  const report = evaluate(calibrate(noMatch, documents), documents);
  assert.equal(report.holdout.hits, 0);
  assert.equal(report.holdout.meanWrongBytes, 0);
  assert.equal(report.holdout.abstentionRate, 1);
  assert.equal(report.meetsOfflineTargets, false);
});

test('blind scoring measures every pair with frozen thresholds and rejects overlap with either split', () => {
  const record = calibrate(
    [
      ...rows.slice(0, 2),
      { expected: null, zh: '继续', en: 'Continue' },
      { expected: null, zh: '好的', en: 'OK' }
    ],
    documents
  );
  const blind = [rows[2], { expected: null, zh: '谢谢', en: 'Thanks' }];
  const report = evaluateBlind(record, blind, documents);
  assert.equal(evaluateBlind(record, [rows[2]], documents).meetsOfflineTargets, false);
  assert.deepEqual(report.frozen, record.frozen);
  assert.equal(report.blind.queries, 4);
  assert.equal(report.blind.positive, 2);
  assert.equal(report.byLanguage.zh.queries, 2);
  assert.equal(report.byLanguage.en.queries, 2);
  assert.equal(report.qualityGate, 'not_evaluated');
  assert.notEqual(
    report.blindDigest,
    evaluateBlind(record, [rows[3], blind[1]], documents).blindDigest
  );
  for (const prior of [...record.rows, ...blind]) {
    if (prior.expected !== null)
      assert.throws(
        () =>
          evaluateBlind(record, [...blind, { ...rows[3], expected: prior.expected }], documents),
        /repeated operation/
      );
    for (const patch of [{ en: prior.en.toUpperCase() + '！' }, { zh: ' ' + prior.zh + '。' }])
      assert.throws(
        () => evaluateBlind(record, [...blind, { ...rows[3], ...patch }], documents),
        /duplicated query/
      );
  }
  assert.throws(() => evaluateBlind(record, blind, documents.slice(1)), /Changed corpus/);
  for (const key of ['version', 'indexDigest', 'calibrationDigest', 'holdoutDigest', 'config']) {
    const changed = structuredClone(record);
    if (key === 'config') changed.frozen.config.minScore++;
    else changed.frozen[key] += 1;
    assert.throws(() => evaluateBlind(changed, blind, documents), /Changed corpus/);
  }
});

test('raw blind recall counts only operations before routing and charges UTF-8 bytes for false starts', () => {
  const description = '新建图形 New design';
  const index = createCapabilityIndex([
    { name: 'a', kind: 'plugin', owner: 'a', description },
    ...['a.1', 'a.2', 'a.3', 'a.4', 'a.5'].map((name) => ({ name, owner: 'a', description }))
  ]);
  const frozen = {
    config: { topK: 5, maxTools: 16, maxBytes: 8192, minScore: 0, minOwnerShare: 0.5 }
  };
  const report = reportBlind(index, frozen, [
    { expected: 'a.5', zh: '新建图形', en: 'New design' },
    { expected: null, zh: '请新建图形', en: 'Continue' }
  ]);
  const bytes = Buffer.byteLength(JSON.stringify({ name: 'a.1', description, parameters: {} }));
  assert.deepEqual(report.blind.raw, { top1: 0, top5: 2, top1Rate: 0, top5Rate: 1 });
  assert.equal(report.blind.hits, 0);
  assert.equal(report.blind.meanWrongBytes, (3 * bytes) / 4);
  assert.equal(report.byLanguage.zh.falseStarts, 1);
  assert.equal(report.byLanguage.en.falseStarts, 0);
  assert.equal(report.byLanguage.en.abstentionRate, 0.5);
});
