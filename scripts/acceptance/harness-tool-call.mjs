import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { exampleArguments, validArguments } from './harness-tool-arguments.mjs';
import { toolCatalog } from './harness-tool-catalog.mjs';

const seed = 'keeco-tool-call-v1';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sources = ['builtin', 'session', 'connector'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const indirect = {
  id: 'tools.call',
  description:
    '用已装载的操作名 name 和参数对象 args 调用操作。Call a loaded operation by name with its arguments object.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'args'],
    properties: { name: { type: 'string' }, args: { type: 'object' } }
  }
};

function sample(catalog) {
  assert.equal(new Set(catalog.map((t) => t.name)).size, catalog.length);
  return sources.flatMap((source, index) => {
    const group = catalog
      .filter((t) => t.source === source)
      .map(({ source, ...tool }) => ({
        source,
        tool,
        bytes: Buffer.byteLength(JSON.stringify(tool)),
        rank: hash([seed, tool.name])
      }))
      .sort((a, b) => a.bytes - b.bytes || a.rank.localeCompare(b.rank));
    const n = group.length;
    assert(n >= 10, 'Insufficient operations in ' + source);
    // Within-source thirds avoid dropping sources whose definitions are generally smaller.
    return [0, 1, 2].flatMap((size) => {
      const count = 3 + Number(index === size);
      const length = Math.floor(n / 3) + Number((size - index + 3) % 3 < n % 3);
      return group
        .splice(0, length)
        .sort((a, b) => a.rank.localeCompare(b.rank))
        .slice(0, count)
        .map(({ rank, ...row }) => ({ ...row, size }));
    });
  });
}

export function experiment(catalog = toolCatalog()) {
  const selected = sample(catalog),
    skipped = [],
    trials = [];
  assert.equal(selected.length, 30);
  for (const [index, { tool, source, size, bytes }] of selected.entries()) {
    const { name, description, parameters } = tool;
    const expected = exampleArguments(parameters);
    const content = JSON.stringify({ loaded: [tool] });
    const reason = !object(expected)
      ? 'arguments'
      : Buffer.byteLength(content) > 8192
        ? 'budget'
        : null;
    if (reason) {
      skipped.push({ name, source, size, bytes, reason });
      continue;
    }
    const prompt = {
      role: 'user',
      content: '用这些值调用操作 ' + name + '。参数为 ' + JSON.stringify(expected)
    };
    const load = { id: 'load_1', name: 'tools.load', arguments: JSON.stringify({ names: [name] }) };
    for (let i = 0; i < 3; i++) {
      const arms = ['native', 'indirect'];
      if ((index + i) % 2) arms.reverse();
      for (const arm of arms) {
        const request =
          arm === 'native'
            ? { tools: [{ id: name, description, inputSchema: parameters }], transcript: [prompt] }
            : {
                tools: [indirect],
                transcript: [
                  prompt,
                  { role: 'assistant', content: '', toolCalls: [load] },
                  { role: 'tool', toolName: load.name, toolCallId: load.id, content }
                ]
              };
        trials.push({
          id: [name, i, arm].join('/'),
          source,
          size,
          bytes,
          arm,
          tool,
          expected,
          request
        });
      }
    }
  }
  return { seed, digest: hash([seed, selected, trials]), skipped, trials };
}

export function firstCallError({ arm, tool, expected }, call) {
  if (!call) return 'no_call';
  if (call.name !== (arm === 'native' ? tool.name : indirect.id)) return 'wrong_tool';
  let args = call.arguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return 'invalid_json';
    }
  }
  if (arm === 'indirect') {
    if (
      !object(args) ||
      !Object.hasOwn(args, 'args') ||
      !Object.hasOwn(args, 'name') ||
      Object.keys(args).length !== 2
    )
      return 'envelope_shape';
    if (args.name !== tool.name) return 'envelope_name';
    args = args.args;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        return 'envelope_json';
      }
    }
    if (!object(args)) return 'envelope_args';
  }
  if (!object(args) || !validArguments(tool.parameters, args)) return 'invalid_arguments';
  return isDeepStrictEqual(args, expected) ? null : 'different_values';
}

function compare(pairs) {
  const stats = (arm) => {
    const errors = pairs.map((pair) => pair[arm]).filter(Boolean);
    return {
      total: pairs.length,
      correct: pairs.length - errors.length,
      errors: Object.fromEntries(
        Object.entries(Object.groupBy(errors, (error) => error)).map(([key, v]) => [key, v.length])
      )
    };
  };
  const native = stats('native'),
    indirect = stats('indirect');
  const paired = { bothCorrect: 0, nativeOnly: 0, indirectOnly: 0, bothWrong: 0, unavailable: 0 };
  for (const pair of pairs) {
    if (pair.native === 'request_failed' || pair.indirect === 'request_failed')
      paired.unavailable++;
    else if (!pair.native && !pair.indirect) paired.bothCorrect++;
    else if (!pair.native) paired.nativeOnly++;
    else if (!pair.indirect) paired.indirectOnly++;
    else paired.bothWrong++;
  }
  const comparable =
    native.correct > 0 && indirect.errors.no_call !== indirect.total && paired.unavailable === 0;
  const deltaPoints = comparable
    ? (100 * (indirect.correct - native.correct)) / native.total
    : null;
  return {
    native,
    indirect,
    paired,
    comparable,
    deltaPoints,
    withinFivePoints: comparable ? deltaPoints >= -5 : null
  };
}

export function score(plan, record) {
  assert(
    record.digest === plan.digest &&
      Array.isArray(record.results) &&
      record.results.length === plan.trials.length,
    'Mismatched or incomplete experiment'
  );
  const byId = new Map(record.results.map((row) => [row.id, row]));
  assert.equal(byId.size, record.results.length, 'Duplicate trial result');
  const grouped = new Map();
  for (const trial of plan.trials) {
    const { id, source, size, arm } = trial;
    const row = byId.get(id);
    assert(Array.isArray(row?.toolCalls), 'Each trial requires a result with a toolCalls array');
    const key = id.slice(0, id.lastIndexOf('/'));
    const pair = grouped.get(key) ?? { source, size };
    assert(
      (arm === 'native' || arm === 'indirect') && !Object.hasOwn(pair, arm),
      'Invalid trial pair'
    );
    const failed =
      row.ok === false ||
      row.error != null ||
      row.failure != null ||
      (row.status !== undefined &&
        ![200, 'ok', 'success', 'succeeded', 'completed'].includes(row.status));
    pair[arm] = failed ? 'request_failed' : firstCallError(trial, row.toolCalls[0]);
    grouped.set(key, pair);
  }
  const pairs = [...grouped.values()];
  assert.equal(pairs.length * 2, plan.trials.length, 'Incomplete trial pair');
  const split = (key, values) =>
    Object.fromEntries(
      values.map((value) => [value, compare(pairs.filter((pair) => pair[key] === value))])
    );
  // The digest binds the trial list, not the origin of the supplied responses.
  return {
    qualityGate: 'not_evaluated',
    ...compare(pairs),
    bySource: split('source', sources),
    bySize: split('size', [0, 1, 2])
  };
}

if (import.meta.main) {
  const plan = experiment();
  const command = process.argv[2];
  assert([undefined, '--plan', '--score'].includes(command));
  const { trials, ...summary } = plan;
  if (command === '--plan') console.log(JSON.stringify(plan));
  else
    console.log(
      JSON.stringify(
        {
          ...summary,
          requests: trials.length,
          scores: command === '--score' ? score(plan, JSON.parse(readFileSync(0, 'utf8'))) : null
        },
        null,
        2
      )
    );
}
