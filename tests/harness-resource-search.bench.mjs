import assert from 'node:assert/strict';
import { catalogScope } from '../scripts/acceptance/harness-efficiency-summary.mjs';
import { runEfficiency } from '../scripts/acceptance/harness-efficiency-runner.mjs';
import {
  modelId,
  reply,
  resourceSearches,
  roundResults,
  toolRound,
  usageAt
} from './fixtures/harness-efficiency-fixture.mjs';

// A deterministic client for the actual Session, grant, catalog and receipt paths.
// Neither the fixture's token counts nor its answers measure model performance.
const output = process.argv[2];
const grouped = process.argv.includes('--grouped');
const repeats = Number(process.argv[3] ?? 3);
assert(output && Number.isInteger(repeats) && repeats > 0 && repeats <= 10);
const scenarios = [
  ['control', '无需工具，回复 OK。'],
  ['named', '查找本机 Office 插件。', { kind: 'plugin', query: 'Office' }],
  ['purpose', '查找支持录音转文字的资源。', { query: '录音转文字' }],
  ['skills', '查找本机可用的技能。', { kind: 'skill', limit: 5 }],
  ['missing', '查询本机是否存在 zephyr_ghost_product。', { query: 'zephyr_ghost_product' }],
  ['lookup', '读取本机自动化任务清单。', { kind: 'plugin', query: '自动化' }],
  [
    'inventory',
    '列出本机 MCP 连接和智能体。',
    ...(grouped
      ? [{ kinds: ['mcp', 'agent'], limit: 50 }]
      : [
          { kind: 'mcp', limit: 50 },
          { kind: 'agent', limit: 50 }
        ])
  ]
];
const tasks = scenarios.map(([id, prompt]) => ({ id, prompts: [prompt] }));
const runs = new Map();
const upstream = {
  modelId,
  protocol: 'openai.chat',
  contextLength: 131072,
  maxOutputTokens: 4096,
  async close() {},
  async request(body, _signal, identity) {
    const respond = (n, content) =>
      reply(body.stream, n, { role: 'assistant', content }, usageAt(n, false));
    if (identity.purpose !== 'model') return respond(0, 'Catalog');
    let state = runs.get(identity.runId);
    if (!state) {
      const input = JSON.stringify(body.messages);
      const row = scenarios.find(([, prompt]) => input.includes(prompt));
      assert(row);
      const [id, , ...queries] = row;
      state = { id, rounds: queries.map(resourceSearches), calls: [], step: 0, results: [] };
      runs.set(identity.runId, state);
    }
    const n = ++state.step;
    if (state.calls.length) state.results.push(...roundResults(body, state.calls));
    const send = (requests) => toolRound(body, n, state.calls, requests);
    if (n <= state.rounds.length) return send(state.rounds[n - 1]);
    if (state.id === 'lookup' && n === 2)
      return send([['tools.load', { names: ['automation.list'] }]]);
    if (state.id === 'lookup' && n === 3) return send([['automation.list', {}]]);
    const found = state.results.flatMap((page) => page.items ?? []);
    return respond(
      n,
      state.id === 'lookup'
        ? JSON.stringify(state.results.at(-1).tasks)
        : state.id === 'control'
          ? 'OK'
          : JSON.stringify(found.map((row) => row.id))
    );
  }
};
await runEfficiency({
  upstream,
  output,
  repeats,
  selectedTasks: tasks,
  verify({ turns, tools, id }) {
    assert.equal(turns[0].status, 'succeeded');
    const final = turns[0].final.trim();
    if (id === 'control') assert.equal(final, 'OK');
    else {
      const ids = JSON.parse(final);
      if (id === 'named') assert.equal(ids[0], 'office');
      if (id === 'purpose') assert(ids.includes('meeting'));
      if (id === 'inventory') assert(ids.includes('codex'));
      if (id === 'skills') {
        assert.equal(ids.length, 5);
        assert.equal(new Set(ids).size, ids.length);
        assert(ids.includes('@keeco/plugins/documents/builtin.office.excel-table'));
      }
      if (['missing', 'lookup'].includes(id)) assert.deepEqual(ids, []);
    }
    const state = runs.get(turns[0].runId);
    assert.equal(state.id, id);
    assert(tools.every((t) => t.ok && t.dispatched));
    const searches = state.rounds.flat();
    assert.equal(tools.length, searches.length + (id === 'lookup' ? 2 : 0));
    assert.equal(state.results.length, tools.length);
    if (id === 'lookup') {
      assert.equal(tools.at(-1).name, 'automation.list');
      assert(state.results[1].loadedTools.includes('automation.list'));
    }
    for (const [i, [name]] of searches.entries()) {
      const result = state.results[i];
      const call = state.calls[i];
      const receipt = tools.find((tool) => tool.callId === 'tool:' + call.id);
      assert.equal(receipt.name, name);
      assert.equal(receipt.searchRound, call.step);
      assert.deepEqual(receipt.catalogItems, result.items);
      assert.equal(result.unavailableSources.length, 0);
      if (id === 'skills') {
        assert(result.items.every((row) => row.status === 'not-installed' && !row.use));
        assert.deepEqual(
          JSON.parse(final),
          result.items.map((row) => row.id)
        );
      }
      assert(result.items.every((item) => item.kind === catalogScope(name)));
    }
    return { checked: state.results.length };
  }
});
