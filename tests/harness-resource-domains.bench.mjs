import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { runEfficiency } from '../scripts/acceptance/harness-efficiency-runner.mjs';
import { modelId, reply, usageAt } from './fixtures/harness-efficiency-fixture.mjs';

// Synthetic model responses test the isolated Session's actual grants and receipts.
const output = process.argv[2];
assert(output, 'Pass a JSON report path');
const domains = {
  'plugins.search': 'plugin',
  'agent.search': 'agent',
  'skill.search': 'skill',
  'mcp.search': 'mcp',
  'model.search': 'model',
  'workflow.search': 'workflow'
};
const names = Object.keys(domains);
const foreignTenant = 'untrusted-scope-override';
const rounds = [
  names.map((name) => [name, { source: 'host', limit: 5 }]),
  [['model.search', { tenantId: foreignTenant }]]
];
const wireName = (name) => name.replaceAll('.', '_');
const privateFields =
  /"(?:tenantId|userId|accountId|ownerId|apiKey|providerKey|nativeOperations|upstreamModelId|catalogItems|searchArguments)"\s*:/;
const schemas = [];
const receipts = new Map();
const upstream = {
  modelId,
  protocol: 'openai.chat',
  contextLength: 131072,
  maxOutputTokens: 4096,
  async close() {},
  async request(body, _signal, identity) {
    if (identity.purpose !== 'model')
      return reply(body.stream, 0, { role: 'assistant', content: 'Catalog' }, usageAt(0, false));
    const step = schemas.length;
    schemas.push(new Map(body.tools.map(({ function: tool }) => [tool.name, tool.parameters])));
    for (const row of body.messages)
      if (row.role === 'tool') receipts.set('tool:' + row.tool_call_id, row.content);
    const message = { role: 'assistant', content: rounds[step] ? '' : 'CHECKED' };
    if (rounds[step])
      message.tool_calls = rounds[step].map(([name, args], index) => ({
        ...(body.stream ? { index } : {}),
        id: 'domain_' + step + '_' + index,
        type: 'function',
        function: { name: wireName(name), arguments: JSON.stringify(args) }
      }));
    return reply(body.stream, step + 1, message, usageAt(step + 1, false));
  }
};

const report = await runEfficiency({
  upstream,
  output,
  repeats: 1,
  selectedTasks: [
    {
      id: 'domains',
      prompts: ['分别核对本机可见的插件、智能体、技能、MCP、模型和工作流。只读，不要启动或安装。']
    }
  ],
  verify({ turns, tools }) {
    assert.equal(turns[0].status, 'succeeded');
    assert.equal(turns[0].final.trim(), 'CHECKED');
    assert.equal(schemas.length, 3);
    assert.equal(tools.length, names.length + 1);
    const reads = tools.slice(0, -1);
    const refused = tools.at(-1);
    const counts = {};
    for (const [name, kind] of Object.entries(domains)) {
      const schema = schemas[0].get(wireName(name));
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(Object.keys(schema.properties).sort(), [
        'limit',
        'query',
        'reviewRequests',
        'source'
      ]);
      const read = reads.find((row) => row.name === name);
      assert(read.ok && read.dispatched && read.sideEffect === 'none' && read.searchRound === 1);
      const wire = receipts.get(read.callId);
      assert(!privateFields.test(wire));
      const view = JSON.parse(wire);
      assert.deepEqual(view.unavailableSources, []);
      assert(isDeepStrictEqual(view.items, read.catalogItems), name + ' receipt mismatch');
      assert(view.items.length <= 5 && view.items.every((item) => item.kind === kind));
      if (kind === 'model')
        assert.deepEqual(
          view.items.map((row) => row.name),
          [modelId]
        );
      counts[kind] = view.items.length;
    }
    assert(counts.plugin > 0 && counts.agent > 0);
    // Browsing a category does not select a specific resource's operations.
    assert.deepEqual(new Set(schemas[1].keys()), new Set(schemas[0].keys()));
    assert.equal(refused.name, 'model.search');
    assert.equal(refused.dispatched, false);
    assert(!refused.ok && !refused.catalogItems && refused.failure.message.includes('tenantId'));
    return { synthetic: true, counts, refusedScopeOverride: true };
  }
});
assert.deepEqual(report.unassigned, { attempts: 0, receipts: 0 });
const saved = await readFile(output, 'utf8');
assert(!saved.includes(foreignTenant) && !privateFields.test(saved));
