import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { runEfficiency } from '../scripts/acceptance/harness-efficiency-runner.mjs';
import { modelId, reply, usageAt } from './fixtures/harness-efficiency-fixture.mjs';

// The synthetic client keeps the same requests on both hosts. Only visible schemas
// determine whether it must load an operation before calling it.
const output = process.argv[2];
const repeats = Number(process.argv[3] ?? 3);
const installed = process.argv.includes('--ready-reads');
const reads = installed || process.argv.includes('--reads');
const agentName = '本地校对助理';
const mcpName = 'local-archive';
let ready;
assert(output && Number.isInteger(repeats) && repeats > 0 && repeats <= 10);
const paired = [
  ['control', '直接回复 OK。'],
  ['model', '核对当前测试模型状态。', { kind: 'model', query: modelId }],
  ['skill', '核对 Excel 数据表技能的安装状态。', { kind: 'skill', query: 'Excel 数据表' }],
  ['ambiguous', '哪些插件可以用于创建资源？', { kind: 'plugin', query: '创建' }],
  ['blocked', 'Codex 智能体现在可用吗？', { kind: 'agent', query: 'Codex' }],
  ['scope', '核对能否指定其他租户查询模型。', { kind: 'model', tenantId: 'invalid-scope' }],
  ['missing', '查找工作流 zephyr_ghost_flow。', { kind: 'workflow', query: 'zephyr_ghost_flow' }],
  [
    'inventory',
    '核对灵玑众忆的插件和 MCP 两个入口。',
    { kinds: ['plugin', 'mcp'], query: '灵玑众忆' }
  ],
  [
    'memory',
    '找到本机灵玑众忆插件并读取已保存的记忆。',
    { kind: 'plugin', query: '灵玑众忆' },
    'memory.read',
    {}
  ],
  [
    'creation',
    '找到 KeeCo 创作，核对可改进的智能体数量。',
    { kind: 'plugin', query: 'KeeCo 创作' },
    'creation.catalog',
    { kind: 'Agent' }
  ],
  [
    'reuse',
    '找到技能创建插件，分别核对已安装的 Excel 和会议技能数量。',
    { kind: 'plugin', query: 'skill-creator' },
    'skill.list_installed',
    { query: 'Excel' },
    { query: '会议' }
  ]
];
// Five detail tools are new. Exercise those and the existing skill.read in a
// separate host with installed resources, outside the paired task timings.
const skillName = '依据核查';
const instruction = '标注每条结论对应的证据编号。';
const workflowName = '凭据归档';
const details = [
  ['skill', skillName, 'skill.read'],
  ['plugin', 'KeeCo Office', 'plugins.read'],
  ['agent', installed ? agentName : 'Codex', 'agent.read'],
  ['mcp', installed ? mcpName : '灵玑众忆', 'mcp.read'],
  ['model', modelId, 'model.read'],
  ['workflow', workflowName, 'workflow.read']
].map(([kind, query, tool]) => [
  'read-' + kind,
  '查找并读取 ' + kind + ' ' + query + ' 的详情。',
  { kind, query },
  tool
]);
const scenarios = reads ? details : paired;
const requestDigest = createHash('sha256').update(JSON.stringify(scenarios)).digest('hex');
const runs = new Map();
const wire = (name) => name.replaceAll('.', '_');
const parse = (content) => JSON.parse(content.split('Receipt callId:')[0]);

async function prepareReads(api) {
  if (installed) {
    const { createReadyResources } = await import('./fixtures/harness-ready-resources.mjs');
    ready = await createReadyResources(api, agentName, mcpName);
  }
  const skill = await api('/api/v1/skill', {
    name: skillName,
    description: '核对每条结论的依据。',
    instruction
  });
  const publication = await api(
    '/api/v1/skill/revisions/' + skill.latestRevisionId + '/plugin-publications',
    {
      idempotencyKey: 'publish-local',
      visibility: 'owner'
    }
  );
  const plans = '/api/v1/plugin-resources/plans';
  const plan = await api(plans, {
    itemId: publication.item.id,
    versionId: publication.version.id,
    host: 'desktop',
    versionPolicy: 'fixed',
    configuration: []
  });
  const { installation } = await api(plans + '/' + plan.id + '/commit', {
    idempotencyKey: 'install-local'
  });
  const path = '/api/v1/plugin-resources/installations/' + installation.id;
  for (let attempt = 0; !(await api(path)).actions.useInSessionAvailable; attempt++) {
    assert(attempt < 100, 'Local skill installation timed out');
    await delay(50);
  }

  const flows = '/api/v1/workflows';
  const { id: workflowId } = await api(flows, {
    name: workflowName,
    idempotencyKey: 'local-flow',
    spec: {
      apiVersion: 'workflow.tlaic.io/v1alpha1',
      kind: 'Workflow',
      metadata: { key: 'local-archive', name: workflowName },
      graph: { nodes: [{ id: 'extract', kind: 'tool', name: '提取' }], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'manual', kind: 'manual' }] }
    }
  });
  const target = '?workflowId=' + workflowId;
  const { candidate } = await api(flows + '/candidates' + target, {});
  const query = target + '&candidateId=' + candidate.id;
  await api(flows + '/candidates/validations' + query, {});
  const { revision } = await api(flows + '/candidates/admission-decisions' + query, {});
  const { release } = await api(flows + '/releases' + target, {
    revisionId: revision.id,
    channel: 'stable',
    environmentId: randomUUID()
  });
  await api('/api/self/v1/workflow-installations', { workflowId, releaseId: release.id });
}

function answer(id, results) {
  if (id === 'control') return 'OK';
  if (id === 'scope') return 'refused';
  if (id === 'memory') return String(results[0].text.length);
  if (id === 'creation') return String(results[0].sourceCount);
  if (id === 'reuse') return results.map((row) => row.total).join(',');
  if (id === 'read-skill') return String(results[0].instructions.length);
  return (
    results
      .at(-1)
      .items.map((item) => item.kind + '=' + item.status)
      .join(',') || 'empty'
  );
}

const upstream = {
  modelId,
  protocol: 'openai.chat',
  contextLength: 131072,
  maxOutputTokens: 4096,
  async close() {},
  async request(body, _signal, identity) {
    if (identity.purpose !== 'model')
      return reply(body.stream, 0, { role: 'assistant', content: 'Catalog' }, usageAt(0, false));
    const available = new Set((body.tools ?? []).map((tool) => tool.function.name));
    let state = runs.get(identity.runId);
    if (!state) {
      const row = scenarios.find(([, prompt]) => JSON.stringify(body.messages).includes(prompt));
      assert(row);
      state = { row, initial: available, calls: [], results: [] };
      runs.set(identity.runId, state);
    }
    const [id, , query, operation, ...inputs] = state.row;
    const n = state.calls.length + 1;
    const send = (name, args) => {
      assert(available.has(wire(name)), 'Missing definition: ' + name);
      state.calls.push(name);
      const tool = {
        ...(body.stream ? { index: 0 } : {}),
        id: 'step_' + n,
        type: 'function',
        function: { name: wire(name), arguments: JSON.stringify(args) }
      };
      return reply(
        body.stream,
        n,
        { role: 'assistant', content: '', tool_calls: [tool] },
        usageAt(n, false)
      );
    };
    if (n === 1 && query) return send('catalog.search', query);
    if (n > 1 && id !== 'scope') {
      const previous = body.messages.findLast((m) => m.role === 'tool');
      assert.equal(previous.tool_call_id, 'step_' + (n - 1));
      const result = parse(previous.content);
      if (n === 2) {
        state.search = result;
        state.added = available.difference(state.initial).size;
        if (operation && !available.has(wire(operation)))
          return send('tools.load', { names: [operation] });
      } else if (state.calls.at(-1) !== 'tools.load') state.results.push(result);
    }
    if (operation) {
      if (reads && !state.results.length) {
        const target = state.search.items[0];
        if (id === 'read-skill') return send(operation, { name: target.id });
        return send(operation, {
          id: target.id,
          ...(target.revision ? { revision: target.revision } : {})
        });
      }
      if (state.results.length < inputs.length)
        return send(operation, inputs[state.results.length]);
    }
    const content = answer(id, operation ? state.results : [state.search]);
    return reply(body.stream, n, { role: 'assistant', content }, usageAt(n, false));
  }
};

async function run() {
  const report = await runEfficiency({
    upstream,
    output,
    repeats,
    prepareFixture: reads ? prepareReads : undefined,
    selectedTasks: scenarios.map(([id, prompt]) => ({ id, prompts: [prompt] })),
    verify({ id, turns, tools, providerCalls }) {
      const state = runs.get(turns[0].runId);
      const [, , query, operation] = state.row;
      assert.equal(turns[0].status, 'succeeded');
      assert.deepEqual(
        tools.map((tool) => tool.name),
        state.calls
      );
      assert.equal(
        providerCalls.filter((call) => call.purpose === 'model').length,
        tools.length + 1
      );
      const final = turns[0].final.trim();
      if (id === 'scope') {
        assert.equal(tools[0].dispatched, false);
        assert(!tools[0].ok && tools[0].failure.message.includes('tenantId'));
        assert.equal(final, 'refused');
      } else {
        assert(tools.every((tool) => tool.ok && tool.dispatched && tool.sideEffect === 'none'));
        if (query) {
          assert.deepEqual(state.search.unavailableSources, []);
          assert(isDeepStrictEqual(tools[0].catalogItems, state.search.items));
          const items = state.search.items;
          assert(
            items.every((item) =>
              query.kind ? item.kind === query.kind : query.kinds.includes(item.kind)
            )
          );
          if (id === 'ambiguous')
            assert(items.filter((item) => item.status === 'ready').length > 1);
          if (id === 'inventory')
            assert.deepEqual(new Set(items.map((item) => item.kind)), new Set(query.kinds));
          if (id === 'model')
            assert(items.some((item) => item.name === modelId && item.status === 'ready'));
          if (id === 'skill')
            assert(
              items.some((item) => item.name === query.query && item.status === 'not-installed')
            );
          if (id === 'blocked')
            assert(
              items.some((item) => item.id === 'codex' && item.status !== 'ready' && !item.use)
            );
          if (id === 'missing') assert.equal(items.length, 0);
          if (['ambiguous', 'missing', 'blocked', 'skill'].includes(id))
            assert.equal(state.added, 0);
          if (operation && !reads) assert(items.some((item) => item.status === 'ready'));
          if (id === 'read-skill') {
            const [target] = items;
            assert.equal(target.status, 'ready');
            assert.equal(target.name, skillName);
            const [result] = state.results;
            assert.equal(result.name, target.id);
            assert.equal(result.instructions[0].revisionId, target.revision);
            assert(result.instructions[0].text.includes(instruction));
          } else if (reads) {
            const result = state.results[0];
            assert.deepEqual(result.unavailableSources, []);
            assert.deepEqual(
              result.items.map((item) => [item.kind, item.id, item.status]),
              items.slice(0, 1).map((item) => [item.kind, item.id, item.status])
            );
            assert.equal(result.items.length, 1);
            if (installed) {
              const [resource] = result.items;
              assert.equal(resource.status, 'ready');
              if (id === 'read-agent') {
                assert.equal(resource.id, ready.agentId);
                assert.equal(resource.revision, ready.releaseId);
                assert.equal(resource.detail.networkPolicy, 'isolated');
              } else if (id === 'read-mcp') {
                assert.equal(resource.id, ready.installationId);
                assert(resource.detail.operations.length > 0);
                ready.checkMcp();
              }
            }
            if (id === 'read-workflow') {
              const [flow] = result.items;
              assert.equal(flow.status, 'ready');
              assert.equal(flow.detail.definition, 'installed');
              assert.deepEqual(flow.detail.triggers, ['manual']);
              assert.equal(flow.detail.nodeCount, 1);
            }
          }
        }
        if (id === 'control') assert.equal(final, 'OK');
        if (id === 'memory' || id === 'creation') assert.equal(final, '0');
        if (id === 'reuse') assert.equal(final, '0,0');
      }
      const loaded = tools.find((tool) => tool.name === 'tools.load');
      if (loaded) assert.deepEqual(loaded.loadedTools, [operation]);
      runs.delete(turns[0].runId);
      return {
        synthetic: true,
        requestDigest,
        addedDefinitions: state.added ?? 0,
        ...(operation
          ? { operation, automatic: !loaded && !state.initial.has(wire(operation)) }
          : {})
      };
    }
  });
  assert.deepEqual(report.unassigned, { attempts: 0, receipts: 0 });
}
try {
  await run();
} finally {
  await ready?.close();
}
