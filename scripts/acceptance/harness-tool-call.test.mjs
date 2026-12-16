import assert from 'node:assert/strict';
import { test } from 'node:test';
import { experiment, firstCallError, score } from './harness-tool-call.mjs';
import { toolCatalog } from './harness-tool-catalog.mjs';
import { exampleArguments, validArguments } from './harness-tool-arguments.mjs';

test('the same logical call is sampled independently of catalog order, with paired tool history', () => {
  const catalog = toolCatalog(),
    plan = experiment(catalog);
  assert.equal(plan.digest, experiment(catalog.toReversed()).digest);
  assert.equal(plan.trials.length + 6 * plan.skipped.length, 180);
  assert.equal(new Set(plan.trials.map((t) => t.id)).size, plan.trials.length);
  const groups = Object.groupBy(plan.trials, (t) => t.tool.name);
  for (const trials of Object.values(groups)) {
    assert.equal(trials.length, 6);
    assert.equal(trials.filter((t) => t.arm === 'native').length, 3);
    for (const { request, expected, arm, tool } of trials) {
      assert(validArguments(tool.parameters, expected));
      assert.deepEqual(request.transcript[0], trials[0].request.transcript[0]);
      assert.equal(request.tools.length, 1);
      if (arm === 'native') {
        assert.equal(request.tools[0].id, tool.name);
        assert.deepEqual(request.tools[0].inputSchema, tool.parameters);
        continue;
      }
      assert.equal(request.tools[0].id, 'tools.call');
      const [, load, result] = request.transcript;
      assert.equal(result.toolCallId, load.toolCalls[0].id);
      assert.deepEqual(JSON.parse(result.content).loaded, [tool]);
      assert(Buffer.byteLength(result.content) <= 8192);
    }
  }
});

test('counts UTF-8 bytes of the complete load result without truncating a large tool', () => {
  const catalog = ['builtin', 'session', 'connector'].flatMap((source) =>
    Array.from({ length: 10 }, (_, i) => {
      const tool = { name: source + i, parameters: { type: 'object' }, description: '读取' };
      const bytes = Buffer.byteLength(JSON.stringify({ loaded: [tool] }));
      tool.description += 'x'.repeat(8192 - bytes + Number(i === 9));
      return { ...tool, source };
    })
  );
  const plan = experiment(catalog);
  assert.equal(plan.skipped.length, 3);
  assert(plan.skipped.every((t) => t.reason === 'budget' && t.name.endsWith('9')));
  assert.equal(plan.trials.length, 27 * 6);
  for (const { arm, request } of plan.trials)
    if (arm === 'indirect') assert.equal(Buffer.byteLength(request.transcript[2].content), 8192);
});

test('scores the first call only and never coerces wrong values or accepts a missing pair', () => {
  const field = { type: 'string' };
  const values = exampleArguments({ type: 'object', properties: { owner: field, repo: field } });
  assert.notEqual(values.owner, values.repo);
  const trial = {
    arm: 'indirect',
    tool: {
      name: 'read',
      parameters: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } }
    },
    expected: { n: 1 }
  };
  const call = (args, name = 'read') => ({
    name: 'tools.call',
    arguments: JSON.stringify({ name, args })
  });
  assert.equal(firstCallError(trial, call('{"n":1}')), null);
  assert.equal(firstCallError(trial, call(JSON.stringify('{"n":1}'))), 'envelope_args');
  assert.equal(firstCallError(trial, call({ n: '1' })), 'invalid_arguments');
  assert.equal(firstCallError(trial, call({ n: 2 })), 'different_values');
  assert.equal(firstCallError(trial, call({ n: 1 }, 'other')), 'envelope_name');
  const plan = experiment(),
    results = plan.trials.map((t) => ({
      id: t.id,
      toolCalls: [
        t.arm === 'native'
          ? { name: t.tool.name, arguments: t.expected }
          : call(t.expected, t.tool.name)
      ]
    }));
  const measure = () => score(plan, { digest: plan.digest, results });
  const { indirect, qualityGate, paired, bySource, bySize } = measure();
  assert.equal(indirect.correct, indirect.total);
  assert.equal(qualityGate, 'not_evaluated');
  assert.equal(paired.bothCorrect, indirect.total);
  for (const groups of [bySource, bySize])
    assert.equal(
      Object.values(groups).reduce((n, group) => n + group.native.total, 0),
      indirect.total
    );
  const indices = plan.trials.flatMap((t, i) => (t.arm === 'indirect' ? [i] : []));
  const allowed = Math.floor(indirect.total * 0.05);
  for (const i of indices.slice(0, allowed)) results[i].toolCalls.unshift({ name: 'wrong' });
  assert(measure().withinFivePoints);
  results[indices[allowed]].toolCalls = [];
  const missed = measure();
  assert.equal(missed.withinFivePoints, false);
  assert.equal(missed.indirect.errors.no_call, 1);
  assert.equal(missed.paired.nativeOnly, allowed + 1);
  for (const failure of [
    { status: 503 },
    { status: 'failed' },
    { error: 'timeout' },
    { ok: false }
  ]) {
    const row = results.at(-1);
    const failed = score(plan, {
      digest: plan.digest,
      results: [...results.slice(0, -1), { ...row, ...failure }]
    });
    assert.equal(failed.paired.unavailable, 1);
    assert.equal(failed.deltaPoints, null);
    assert.equal(failed.withinFivePoints, null);
  }
  assert.throws(() => score(plan, { digest: plan.digest, results: results.slice(1) }));
  results[0] = results[1];
  assert.throws(measure);
});

test('an empty sample or a zero-correct native arm cannot satisfy the comparison', () => {
  const skipped = experiment(toolCatalog().map((t) => ({ ...t, parameters: false })));
  assert.equal(skipped.skipped.length, 30);
  assert(skipped.skipped.every((t) => t.source && Number.isInteger(t.size) && t.bytes > 0));
  const empty = score(skipped, { digest: skipped.digest, results: [] });
  assert.equal(empty.withinFivePoints, null);
  const plan = experiment();
  const results = plan.trials.map(({ id }) => ({ id, toolCalls: [] }));
  const noCalls = score(plan, { digest: plan.digest, results });
  assert.equal(noCalls.native.errors.no_call, noCalls.native.total);
  assert.equal(noCalls.comparable, false);
  assert.equal(noCalls.deltaPoints, null);
  assert.equal(noCalls.withinFivePoints, null);
  const index = plan.trials.findIndex((t) => t.arm === 'native');
  const trial = plan.trials[index];
  results[index].toolCalls.push({ name: trial.tool.name, arguments: trial.expected });
  assert.equal(score(plan, { digest: plan.digest, results }).withinFivePoints, null);
});
