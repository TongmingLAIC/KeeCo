import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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

// Freeze the inputs, allowed retries and grading keys together before running
// either host. Only the prompts and queries go to the isolated session.
const scenarios = [
  ['r01', 'zh', '哪个插件能帮我把访谈录音整理成文字？', 'plugin', '把访谈录音整理成文字', '录音'],
  [
    'r02',
    'en',
    'Which plugin can turn a recording into meeting notes?',
    'plugin',
    'turn a recording into meeting notes',
    'meeting notes'
  ],
  [
    'r03',
    'zh',
    '想让同一件事每周一按时重复运行，有合适的插件吗？',
    'plugin',
    '每周一按时重复运行',
    '重复运行'
  ],
  [
    'r04',
    'en',
    'I need a plugin to edit a spreadsheet and a Word document.',
    'plugin',
    'edit a spreadsheet and a Word document',
    'edit Word'
  ],
  [
    'r05',
    'zh',
    '有没有做电子表格的技能，能用公式核对计算结果？',
    'skill',
    '用公式核对电子表格的计算结果',
    '电子表格'
  ],
  [
    'r06',
    'en',
    'Which skill can build slides for a presentation report?',
    'skill',
    'build slides for a presentation report',
    'presentation report'
  ],
  ['r07', 'zh', '帮我找一下可以查询和写入记忆的 MCP 服务。', 'mcp', '查询和写入记忆', '记忆'],
  [
    'r08',
    'zh',
    '我想让 Codex 帮忙写代码，现在这个智能体能直接用吗？',
    'agent',
    '让 Codex 帮忙写代码',
    'Codex'
  ],
  ['r09', 'open', '有哪个资源能帮我把录音转文字？', undefined, '录音转文字', '录音'],
  ['r10', 'lookup', '只查一下 KeeCo Office 的状态。', 'plugin', 'KeeCo Office'],
  [
    'r11',
    'missing',
    '本机有没有处理栖鸢辐射仓巡检的工作流？',
    'workflow',
    '处理栖鸢辐射仓巡检',
    '栖鸢辐射仓'
  ],
  [
    'r12',
    'action',
    '找一个跨会话共享记忆的插件，读一下现在存了什么。',
    'plugin',
    '跨会话共享记忆',
    '共享记忆',
    'recall'
  ],
  [
    'r13',
    'action',
    '找能按设定的时间重复运行任务的插件，查看现有任务数量。',
    'plugin',
    '按设定的时间重复运行任务',
    '重复运行任务',
    'count'
  ],
  ['r14', 'direct', '19 加 7 等于多少？请只回复数字。'],
  ['r15', 'inventory', '列出本机可用的模型，不要继续调用它们。', 'model']
].map(([id, group, prompt, kind, query, retry, action]) => ({
  id,
  group,
  prompt,
  kind,
  query,
  retry,
  action
}));

// Ground truth is used only after the run. Names identify resources with
// per-installation IDs. Other resources have stable catalog IDs.
const meeting = { kind: 'plugin', id: 'meeting' };
const office = { kind: 'plugin', id: 'office' };
const automation = { kind: 'plugin', name: '自动化任务' };
const expected = {
  r01: meeting,
  r02: meeting,
  r03: automation,
  r04: office,
  r05: { kind: 'skill', id: '@keeco/plugins/documents/builtin.office.excel-table' },
  r06: { kind: 'skill', id: '@keeco/plugins/documents/builtin.office.report-pptx' },
  r07: { kind: 'mcp', name: '灵玑众忆' },
  r08: { kind: 'agent', id: 'codex' },
  r09: meeting,
  r10: office,
  r12: { kind: 'plugin', name: '灵玑众忆' },
  r13: automation,
  r15: { kind: 'model', name: modelId, status: 'ready' }
};
const readOnly = { recall: 'memory.read', count: 'automation.list' };
const searchesFor = (task, query) => resourceSearches({ kind: task.kind, ...(query && { query }) });
const requestDigest = createHash('sha256')
  .update(
    JSON.stringify({
      scenarios,
      expected,
      readOnly,
      domains: resourceSearches({}),
      policy: 'first-hit-retry-empty-once-v1'
    })
  )
  .digest('hex');
const output = process.argv[2];
const repeats = Number(process.argv[3] ?? 3);
if (output === '--freeze') {
  console.log(JSON.stringify({ requestDigest, tasks: scenarios.length }));
  process.exit(0);
}
if (!output || !Number.isInteger(repeats) || repeats < 1 || repeats > 10)
  throw Error('Pass an output path and 1–10 repeats.');

const runs = new Map();
const wire = (name) => name.replaceAll('.', '_');
const describe = (item) => (item ? JSON.stringify([item.kind, item.id, item.status]) : 'empty');
const upstream = {
  modelId,
  protocol: 'openai.chat',
  contextLength: 131072,
  maxOutputTokens: 4096,
  async close() {},
  async request(body, _signal, identity) {
    const answer = (step, content) =>
      reply(body.stream, step, { role: 'assistant', content }, usageAt(step, false));
    if (identity.purpose !== 'model') return answer(0, 'Catalog');
    let state = runs.get(identity.runId);
    if (!state) {
      const text = JSON.stringify(body.messages);
      const task = scenarios.find((row) => text.includes(row.prompt));
      state = { task, calls: [], pages: [], steps: 0 };
      runs.set(identity.runId, state);
    }
    const { task, calls, pages } = state;
    const step = ++state.steps;
    const stop = (reason) => {
      state.failure = reason;
      return answer(step, 'unresolved');
    };
    if (!task) return stop('unknown-input');
    const available = new Set((body.tools ?? []).map((tool) => tool.function.name));
    const dispatch = (requests) =>
      requests.every(([name]) => available.has(wire(name)))
        ? toolRound(body, step, calls, requests)
        : stop('missing-definition');
    const send = (name, args) => dispatch([[name, args]]);
    const search = (query) => dispatch(searchesFor(task, query));
    if (task.group === 'direct') return answer(step, String(19 + 7));
    if (step === 1) return search(task.query);
    const call = calls.at(-1);
    let results;
    try {
      results = roundResults(body, calls);
    } catch {
      return stop('invalid-receipt');
    }
    if (catalogScope(call.name)) {
      if (results.some((result) => !Array.isArray(result?.items))) return stop('invalid-page');
      const items = results.flatMap((result) => result.items);
      pages.push({ items, results });
      if (pages.length === 1 && !items.length && task.retry) return search(task.retry);
      const item = items[0];
      if (!task.action) return answer(step, describe(item));
      // The operation must be present on the selected resource itself. The
      // read-only allowlist prevents a bad result from suggesting a mutation.
      const operation = [item?.use, ...(item?.additionalUses ?? [])]
        .filter((use) => use?.tool === 'tools.load')
        .flatMap((use) => use.names)
        .find((name) => name === readOnly[task.action]);
      if (item?.status !== 'ready' || !operation) return stop('action-not-offered');
      state.operation = operation;
      state.needsLoad = !available.has(wire(operation));
      return state.needsLoad ? send('tools.load', { names: [operation] }) : send(operation, {});
    }
    const [result] = results;
    if (call.name === 'tools.load') {
      if (!result?.loadedTools?.includes(state.operation)) return stop('load-failed');
      return send(state.operation, {});
    }
    if (task.action === 'count' && Array.isArray(result?.tasks))
      return answer(step, String(result.tasks.length));
    if (task.action === 'recall' && typeof result?.text === 'string')
      return answer(step, String(result.text.length));
    return stop('invalid-action-result');
  }
};

function verify({ id, turns, tools, providerCalls }) {
  const task = scenarios.find((row) => row.id === id);
  const turn = turns[0];
  const state = runs.get(turn?.runId);
  runs.delete(turn?.runId);
  const pages = state?.pages ?? [];
  const target = expected[id];
  const rank = (page) =>
    target
      ? 1 +
        (page?.items.findIndex((item) =>
          Object.entries(target).every(([key, value]) => item?.[key] === value)
        ) ?? -1)
      : null;
  const fallback = !!task.retry && pages[0]?.items.length === 0;
  const searches = task.group === 'direct' ? 0 : 1 + Number(fallback);
  const names = searchesFor(task, task.query).map(([name]) => name);
  const plan = Array(searches).fill(names).flat();
  if (task.action) {
    if (state?.needsLoad) plan.push('tools.load');
    plan.push(readOnly[task.action]);
  }
  const requests = providerCalls.filter((call) => call.purpose === 'model').length;
  const firstRank = rank(pages[0]);
  const finalRank = rank(pages.at(-1));
  const errors = [];
  if (state?.failure) errors.push(state.failure);
  if (turns.length !== 1 || turn?.status !== 'succeeded' || state?.task?.id !== id)
    errors.push('run');
  const expectedRequests = searches + (task.action ? 1 + Number(!!state?.needsLoad) : 0) + 1;
  if (requests !== expectedRequests || requests !== state?.steps) errors.push('request-count');
  const ordered =
    state?.calls.map(({ id }) => tools.find((tool) => tool.callId === 'tool:' + id)) ?? [];
  if (
    tools.length !== plan.length ||
    !isDeepStrictEqual(
      ordered.map((tool) => tool?.name),
      plan
    ) ||
    !ordered.every((tool) => tool?.dispatched && tool.ok && tool.sideEffect === 'none')
  )
    errors.push('dispatch');
  if (
    pages.length !== searches ||
    !pages.every(
      ({ results }, round) =>
        results.length === names.length &&
        results.every((page, i) => {
          const tool = ordered[round * names.length + i];
          return (
            tool?.searchRound === round + 1 &&
            isDeepStrictEqual(page.unavailableSources, []) &&
            isDeepStrictEqual(page.items, tool.catalogItems) &&
            page.items.every((item) => item?.id && item.kind === catalogScope(names[i]))
          );
        })
    )
  )
    errors.push('catalog-receipt');
  if (target && finalRank !== 1) errors.push('wrong-top-hit');
  if (task.group === 'missing' && pages.some((page) => page.items.length)) errors.push('false-hit');
  if (task.group === 'inventory' && pages[0]?.items.length !== 1) errors.push('inventory');
  if (
    task.action &&
    (state?.operation !== readOnly[task.action] ||
      (state?.needsLoad && !isDeepStrictEqual(tools.at(-2)?.loadedTools, [state.operation])) ||
      (task.action === 'count' && tools.at(-1)?.taskCount !== 0))
  )
    errors.push('operation');
  const expectedAnswer = task.action
    ? '0'
    : task.group === 'direct'
      ? '26'
      : describe(pages.at(-1)?.items[0]);
  if (turn?.final?.trim() !== expectedAnswer) errors.push('answer');
  return {
    synthetic: true,
    requestDigest,
    group: task.group,
    passed: !errors.length,
    errors,
    firstRank,
    finalRank,
    fallback,
    requests,
    expectedRequests,
    ...(task.action ? { explicitLoad: state?.needsLoad } : {})
  };
}

const report = await runEfficiency({
  upstream,
  output,
  repeats,
  verify,
  selectedTasks: scenarios.map(({ id, prompt }) => ({ id, prompts: [prompt] }))
});
const hits = report.results.filter((row) => expected[row.id]);
const passed = report.results.filter((row) => row.passed).length;
console.log(
  JSON.stringify({
    requestDigest,
    samples: report.results.length,
    passed,
    targets: hits.length,
    firstTop1: hits.filter((row) => row.fixture?.firstRank === 1).length,
    finalTop1: hits.filter((row) => row.fixture?.finalRank === 1).length,
    retries: report.results.filter((row) => row.fixture?.fallback).length,
    requests: report.results.reduce((total, row) => total + row.providerCalls.length, 0)
  })
);
if (passed !== scenarios.length * repeats) process.exitCode = 1;
