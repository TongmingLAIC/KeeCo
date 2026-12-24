import { expect, it } from 'vitest';
import { sealModelDispatchInput, type CallCorrelationRecord } from '@keeco/harness';
import {
  currentRuntimeCatalog,
  NativeToolVisibility,
  registerRuntimeCatalog
} from '../packages/execution-plane/src/harness/tool-visibility.js';
import {
  boundProductSummaries,
  capabilityContexts
} from '../packages/execution-plane/src/harness/capability-context.js';
import { buildExecutionBinding, type BoundTool } from '@keeco/agent-runtime';
import { catalogSearchTools, type SessionCatalogItem } from '@keeco/contracts';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';

const schema = (name: string) => ({ name, description: name, parameters: {} });
const definition = (name: string): ToolDefinition => ({
  ...schema(name),
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({})
});

it('exposes the aggregate first and adds only the requested resource search', () => {
  const visibility = new NativeToolVisibility();
  const all = ['catalog.search', 'tools.load', ...catalogSearchTools].map(schema);
  const names = () => visibility.project(all).map((entry) => entry.name);
  expect(names()).toEqual(['catalog.search', 'tools.load']);
  visibility.observe('tools.load', undefined, {
    toolDiscovery: 'catalog-v2',
    loadedTools: ['model.search']
  });
  expect(names()).toEqual(['catalog.search', 'tools.load', 'model.search']);
});

it('shows requested initial definitions only when present in the current authorized registry', () => {
  const visibility = new NativeToolVisibility(['meeting.transcript.wait', 'unbound.tool']);
  const schemas = ['tools.load', 'meeting.transcript.wait', 'workspace.files.write'].map(
    (name) => ({
      name,
      description: name,
      parameters: {}
    })
  );
  expect(visibility.project(schemas).map((tool) => tool.name)).toEqual([
    'tools.load',
    'meeting.transcript.wait'
  ]);
  expect(visibility.project(schemas.slice(0, 1)).map((tool) => tool.name)).toEqual(['tools.load']);
});

it('does not load tools from forged, failed, unexecuted or foreign capability results', () => {
  const result = { toolDiscovery: 'catalog-v2', loadedTools: ['workspace.files.write'] };
  const visibility = new NativeToolVisibility();
  visibility.observe('untrusted.plugin', undefined, result);
  visibility.observe('tools.load', 'write', result);
  const receipt: CallCorrelationRecord = {
    runId: 'run',
    callId: 'call',
    attemptId: 'attempt',
    kind: 'tool',
    providerOrTool: 'tools.load',
    intent: {
      arguments: {},
      schemaDigest: 'schema',
      sideEffect: 'none',
      executionPin: { capability: 'tools.load' }
    },
    receipt: {
      outcome: 'succeeded',
      toolResultVersion: 'native-tool-result-v1',
      result: { isError: false, value: result, content: [] }
    }
  };
  visibility.restore(
    [
      { ...receipt, intent: { ...receipt.intent!, notDispatched: true } },
      { ...receipt, receipt: { ...receipt.receipt!, outcome: 'failed' } },
      {
        ...receipt,
        intent: { ...receipt.intent!, executionPin: { capability: 'untrusted.plugin' } }
      }
    ],
    'session'
  );
  const schemas = ['tools.load', 'workspace.files.write'].map((name) => ({
    name,
    description: name,
    parameters: {}
  }));
  expect(visibility.project(schemas).map((tool) => tool.name)).toEqual(['tools.load']);
  visibility.restore([receipt], 'session');
  expect(visibility.project(schemas).map((tool) => tool.name)).toEqual([
    'tools.load',
    'workspace.files.write'
  ]);
  // Retraction still wins over a historical discovery result.
  expect(visibility.project(schemas.slice(0, 1)).map((tool) => tool.name)).toEqual(['tools.load']);
});

it.each(['agent.result', 'session.evidence.read'])(
  'keeps authorized %s readback visible without discovery and never invents an unbound tool',
  (name) => {
    const visibility = new NativeToolVisibility();
    const schema = { name, description: 'Read a recorded result', parameters: {} };
    expect(visibility.project([schema])).toEqual([schema]);
    expect(visibility.project([])).toEqual([]);
  }
);

it('keeps discovery offered and appends newly visible definitions', () => {
  const v = new NativeToolVisibility(['office.read']);
  // The registry hands definitions over sorted by name.
  const schemas = [
    'agent.result',
    'documents.export',
    'office.listthemes',
    'office.read',
    'tools.load'
  ].map((name) => ({ name, description: name, parameters: {} }));
  const names = () => v.project(schemas).map((tool) => tool.name);
  const start = ['agent.result', 'office.read', 'tools.load'];
  expect(names()).toEqual(start);
  // An exact hit still leaves discovery available for the same decision.
  v.observe('tools.load', undefined, {
    toolDiscovery: 'catalog-v2',
    loadedTools: ['office.listthemes'],
    nextTool: 'office.listthemes'
  });
  expect(names()).toEqual([...start, 'office.listthemes']);
  // A later load sorts before the earlier one by name, yet lands after it: the
  // definitions already sent stay byte-identical at the front of the request.
  v.observe('tools.load', undefined, {
    toolDiscovery: 'catalog-v2',
    loadedTools: ['documents.export', 'office.read', 'office.listthemes']
  });
  expect(names()).toEqual([...start, 'office.listthemes', 'documents.export']);
  // Retraction removes a definition without reordering the rest.
  expect(
    v.project(schemas.filter((tool) => tool.name !== 'office.listthemes')).map((t) => t.name)
  ).toEqual([...start, 'documents.export']);
  // A definition that becomes visible without a load is appended as well.
  const later = { name: 'catalog.consult', description: 'consult', parameters: {} };
  expect(
    v.project([later, ...schemas], new Set(['catalog.consult'])).map((tool) => tool.name)
  ).toEqual([...start, 'office.listthemes', 'documents.export', 'catalog.consult']);
});

it('gives an operation a position only when it first appears in a request', () => {
  const v = new NativeToolVisibility();
  const load = schema('tools.load');
  const delayed = schema('documents.export');
  const ready = schema('office.read');
  v.project([load]);
  v.observe('tools.load', undefined, {
    toolDiscovery: 'catalog-v2',
    loadedTools: [delayed.name, ready.name]
  });
  expect(v.project([delayed, load], undefined, false)).toEqual([load, delayed]);
  expect(v.project([ready, load])).toEqual([load, ready]);
  expect(v.project([delayed, ready, load])).toEqual([load, ready, delayed]);
  expect(v.project([delayed, load])).toEqual([load, delayed]);
});

it('restores model request order through delayed visibility and retraction', () => {
  const receipt = (callId: string, loadedTools: string[]): CallCorrelationRecord => ({
    runId: 'run',
    callId,
    attemptId: 'attempt',
    kind: 'tool',
    providerOrTool: 'tools.load',
    intent: {
      arguments: {},
      schemaDigest: 'schema',
      sideEffect: 'none',
      executionPin: { capability: 'tools.load' }
    },
    receipt: {
      outcome: 'succeeded',
      toolResultVersion: 'native-tool-result-v1',
      result: {
        isError: false,
        value: { toolDiscovery: 'catalog-v2', loadedTools },
        content: []
      }
    }
  });
  const delayed = schema('documents.export');
  const ready = schema('office.read');
  const load = schema('tools.load');
  const schemas = [delayed, ready, load];
  const model = (
    callId: string,
    tools: typeof schemas,
    purpose?: 'tool-review'
  ): CallCorrelationRecord => ({
    runId: 'run',
    callId,
    attemptId: 'attempt',
    kind: 'model',
    providerOrTool: 'model',
    modelInput: sealModelDispatchInput({ sessionId: 'session', tools, purpose })
  });
  const v = new NativeToolVisibility();
  v.restore(
    [
      model('initial', [load]),
      receipt('first', [delayed.name]),
      receipt('second', [ready.name]),
      model('review', [load, delayed], 'tool-review'),
      model('first-visible', [load, ready]),
      model('retracted', [load])
    ],
    'session'
  );
  expect(v.project(schemas)).toEqual([load, ready, delayed]);

  // Replaying a request saved by the previous ordering rule still uses its recorded order.
  v.restore([model('legacy-order', [load, delayed, ready])], 'session');
  expect(v.project(schemas)).toEqual([load, delayed, ready]);
});

it('guides setup even when no products are bound, only if catalog search is available', () => {
  expect(capabilityContexts([])).toEqual([]);
  const contexts = capabilityContexts([], undefined, undefined, true);
  expect(contexts.map((item) => item.name)).toEqual(['session_capabilities']);
  expect(contexts[0]?.text).toMatch(
    /catalog.search.*setup.*enterprise administrator.*verify access/
  );
});

it('gives each capability kind room for name and description within a shared UTF-8 limit', () => {
  const longSkills = Array.from({ length: 500 }, (_, index) => ({
    kind: 'skill' as const,
    id: 'id-' + index,
    name: 'skill-' + String(index).padStart(3, '0'),
    description: '详细说明'.repeat(80)
  }));
  const contexts = capabilityContexts(
    [
      ...longSkills,
      { kind: 'mcp', id: 'reviews', name: 'Reviews', description: 'Search code review comments' },
      { kind: 'mcp', id: 'other-reviews', name: 'reviews', description: 'Search archived reviews' },
      { kind: 'plugin', id: 'notes', name: 'Notes', description: 'Read project notes' }
    ],
    'skill-498'
  );
  expect(contexts.map((context) => context.name)).toEqual([
    'session_capabilities',
    'available_skills',
    'available_mcp_servers',
    'available_plugins'
  ]);
  expect(
    contexts.reduce((sum, context) => sum + Buffer.byteLength(context.text), 0)
  ).toBeLessThanOrEqual(6144);
  const [guidance, ...catalogs] = contexts;
  expect(guidance?.text).toContain('skill.read');
  expect(guidance?.text).toContain('catalog.search');
  const [skills, mcp, plugins] = catalogs.map(({ text, name }) => JSON.parse(text)[name]);
  expect(skills[0]).toEqual({ name: 'skill-498', description: '详细说明'.repeat(24) });
  expect(skills).not.toHaveLength(longSkills.length);
  expect(mcp.map((row: { name: string }) => row.name)).toEqual(['other-reviews', 'reviews']);
  expect(plugins).toEqual([{ name: 'Notes', description: 'Read project notes' }]);
});

it('shows only live sealed skill summaries to ordinary on-demand runs', async () => {
  const discovery = definition('tools.load');
  registerRuntimeCatalog(discovery, async (_runId, onDemand) => {
    expect(onDemand).toBe(true);
    return {
      catalog: [
        { kind: 'skill', id: 'allowed', name: 'Allowed', digest: 'v1', description: '' },
        { kind: 'skill', id: 'stale', name: 'Stale', digest: 'v2', description: '' },
        { kind: 'skill', id: 'unbound', name: 'Unbound', digest: 'v1', description: '' },
        {
          kind: 'skill',
          id: 'workspace',
          name: 'Workspace',
          digest: 'v1',
          description: '',
          file: { path: 'skill.md', expectedVersion: 3 }
        }
      ]
    };
  });
  const binding = buildExecutionBinding({
    principal: {
      tenantId: 'local',
      workspaceId: 'workspace',
      subject: { kind: 'user', id: 'owner' },
      source: 'http-session',
      delegatedBy: null
    },
    agent: null,
    model: null,
    tools: [{ capability: 'tools.load', capabilityVersion: 'v1', plugin: null, operations: [] }],
    skills: [],
    budget: { maxCalls: 50, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
    compilerVersion: 'test/v1',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    onDemandPluginContext: true,
    workspaceSkillDiscovery: true,
    catalogCandidates: [
      { kind: 'skill', id: 'allowed', digest: 'v1' },
      { kind: 'skill', id: 'stale', digest: 'v1' }
    ]
  });
  const { catalog } = await currentRuntimeCatalog(discovery, 'run', binding);
  expect(catalog.map((row) => row.id)).toEqual(['allowed']);
  expect(await currentRuntimeCatalog(definition('tools.load'), 'run', binding)).toEqual({
    catalog: []
  });
});

it('omits products outside the binding and MCP operations withdrawn from the run registry', () => {
  const item = (
    id: string,
    kind: 'mcp' | 'plugin',
    status: SessionCatalogItem['status'] = 'ready'
  ) => ({ kind, id, name: id, description: id, providerKey: 'shared', url: '', status });
  const pins: BoundTool[] = [
    {
      capability: 'connection',
      capabilityVersion: 'v1',
      plugin: null,
      operations: ['query'],
      sessionPlugin: { installationId: 'authorized-mcp', controlVersion: 1, operations: ['query'] }
    },
    {
      capability: 'notes.read',
      capabilityVersion: 'v1',
      plugin: null,
      operations: [],
      sessionPluginProduct: { sourceNamespace: 'builtin', packageKey: 'notes' }
    }
  ];
  const products = [
    item('authorized-mcp', 'mcp'),
    item('sibling-mcp', 'mcp'),
    { ...item('notes', 'plugin'), providerKey: 'notes' },
    { ...item('disabled', 'plugin', 'unavailable'), providerKey: 'notes' },
    item('container', 'plugin')
  ];
  const operation: ToolDefinition = {
    ...definition('connection.query'),
    description: 'Search scanned documents',
    executionPin: { capability: 'connection', operation: 'query' },
    sideEffect: 'none'
  };
  expect(boundProductSummaries(products, { tools: pins }, [operation])).toEqual([
    {
      kind: 'mcp',
      id: 'authorized-mcp',
      name: 'authorized-mcp',
      description: operation.description
    },
    { kind: 'plugin', id: 'notes', name: 'notes', description: 'notes' }
  ]);
  expect(boundProductSummaries(products, { tools: pins }, []).map((row) => row.id)).toEqual([
    'notes'
  ]);
});
