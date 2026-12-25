import { expect, it } from 'vitest';
import { sealModelDispatchInput, type CallCorrelationRecord } from '@keeco/harness';
import {
  currentRuntimeCatalog,
  fitLoadedTools,
  NativeToolVisibility,
  registerNextTools,
  registerRuntimeCatalog,
  registerToolVisibility
} from '../packages/execution-plane/src/harness/tool-visibility.js';
import {
  boundProductSummaries,
  capabilityContexts,
  searchableProducts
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

it('offers one bounded hop from the current selection or receipt, without granting a call', () => {
  const tools = new Map(
    ['a.read', 'a.write', 'a.view', 'a.more', 'a.other', 'b.write'].map(
      (name) => [name, { ...definition(name), executionPin: { capability: name } }] as const
    )
  );
  const source = tools.get('a.read')!;
  registerNextTools(source, ['b.write', 'a.write', 'a.view', 'a.more', 'a.other']);
  registerNextTools(tools.get('a.write')!, ['a.other']);
  const visibility = new NativeToolVisibility([], (name) => tools.get(name));
  const candidates = ['a.write', 'a.view', 'a.more'];
  expect(visibility.candidates([], ['a.read'])).toEqual(candidates);
  const event = {
    type: 'tool/result',
    surfaceOp: 'append',
    data: { step: 1, message: { toolCallId: 'source', isError: false } }
  } as import('@keeco/harness/runtime/session').SessionEvent;
  const receipt = (result: unknown) =>
    visibility.observeDiscovery(
      source.name,
      { executionPin: source.executionPin },
      result,
      'source'
    );
  receipt({ ok: false });
  expect(visibility.candidates([event])).toEqual([]);
  receipt({ nextTools: ['b.write'] });
  expect(visibility.candidates([event])).toEqual(candidates);
  const page = {
    type: 'tool/result',
    surfaceOp: 'append',
    data: { step: 2, message: { toolCallId: 'page', isError: false } }
  } as typeof event;
  const readBack = (ref: string) =>
    visibility.observeDiscovery(
      'agent.result',
      {
        executionPin: { capability: 'agent.result' },
        arguments: { callId: ref }
      },
      {},
      'page'
    );
  readBack('tool:unknown');
  expect(visibility.candidates([event, page])).toEqual([]);
  readBack('tool:source');
  expect(visibility.candidates([event, page])).toEqual(candidates);
  expect(visibility.loaded('a.write')).toBe(false);
  expect(visibility.project(candidates.map(schema), new Set(['a.view']))).toEqual([
    schema('a.view')
  ]);
  expect(
    visibility.candidates(
      [event, { ...event, type: 'user/message' } as typeof event],
      [],
      ['a.read']
    )
  ).toEqual([]);
  let mounted = false;
  const resumed = new NativeToolVisibility([], (name) => (mounted ? tools.get(name) : undefined));
  const attach = resumed.restore(
    [
      {
        kind: 'tool',
        providerOrTool: 'a.read',
        runId: 'run',
        callId: 'tool:source',
        runtimeCallId: 'source',
        attemptId: 'attempt',
        dispatchState: 'completed',
        intent: {
          arguments: {},
          schemaDigest: 'schema',
          sideEffect: 'none',
          executionPin: source.executionPin
        },
        receipt: {
          outcome: 'succeeded',
          toolResultVersion: 'native-tool-result-v1',
          result: { isError: false, value: {}, content: [] }
        }
      }
    ],
    'session'
  );
  expect(resumed.candidates([event])).toEqual([]);
  mounted = true;
  attach();
  expect(resumed.candidates([event])).toEqual(candidates);
  tools.delete('a.write');
  expect(visibility.candidates([event])).toEqual(['a.view', 'a.more']);
  tools.set(source.name, { ...source, execute: async () => ({}) });
  expect(visibility.candidates([event])).toEqual([]);
});

it('keeps a required entry ahead of optional definitions even when an earlier request had room', () => {
  const view = new NativeToolVisibility(['a.read']);
  const entry = { ...schema('a.read'), description: 'a'.repeat(7300) };
  const edit = { ...schema('a.write'), description: 'b'.repeat(500) };
  const related = new Set([edit.name]);
  expect(view.project([entry, edit], related, true, related)).toHaveLength(2);
  view.fitWithin(15000);
  expect(view.project([entry, edit], related, true, related)).toEqual([entry]);
  expect(view.omitted).toEqual([]);
  view.fitWithin(150000);
  const oversized = { ...edit, description: 'c'.repeat(10000) };
  expect(view.project([entry, oversized], related, true, related)).toEqual([entry]);
});

it('offers all bound resource searches immediately and loads details on demand', () => {
  const visibility = new NativeToolVisibility();
  const initial = ['tools.load', ...catalogSearchTools];
  const all = [...initial, 'model.read'].map(schema);
  const names = () => visibility.project(all).map((entry) => entry.name);
  expect(names()).toEqual(initial);
  visibility.observe('tools.load', undefined, {
    toolDiscovery: 'catalog-v2',
    loadedTools: ['model.read']
  });
  expect(names()).toEqual([...initial, 'model.read']);
  expect(visibility.project([schema('plugins.search')])).toEqual([schema('plugins.search')]);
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

it('keeps every request within the definition budget and rebuilds it after a restart', () => {
  const limit = 80 * 1024;
  const sized = (name: string, kb: number) => ({
    ...definition(name),
    parameters: { description: 'x'.repeat(kb * 1024) }
  });
  const tools = [
    sized('tools.load', 2),
    sized('calendar.read', 1),
    sized('slides.edit', 50),
    sized('slides.manual', 70),
    ...['a', 'b', 'c'].map((name) => sized(`records.${name}`, 18)),
    ...Array.from({ length: 20 }, (_, n) => sized('bulk.read' + n, 9))
  ];
  const lookup = (name: string) => tools.find((tool) => tool.name === name);
  const create = () =>
    new NativeToolVisibility(['slides.manual', 'slides.edit', 'calendar.read'], lookup);
  const ledger: CallCorrelationRecord[] = [];
  const agent = {};
  const live = create();
  registerToolVisibility(agent, live);
  const bytes = (sent: object[]) => Buffer.byteLength(JSON.stringify(sent));
  const request = () => {
    const pick = (visibility: NativeToolVisibility) =>
      visibility.project(tools).map(({ name, description, parameters }) => ({
        name,
        description,
        parameters
      }));
    const resumed = create();
    resumed.restore(ledger, 'session');
    const sent = pick(live);
    expect(pick(resumed)).toEqual(sent);
    ledger.push({
      runId: 'run',
      callId: 'model-' + ledger.length,
      attemptId: 'attempt',
      kind: 'model',
      providerOrTool: 'model',
      modelInput: sealModelDispatchInput({ sessionId: 'session', tools: sent })
    });
    // A request recorded before the interruption is sent again unchanged.
    const replayed = create();
    replayed.restore(ledger, 'session');
    expect(pick(replayed)).toEqual(sent);
    expect(bytes(sent)).toBeLessThanOrEqual(limit);
    return sent.map((tool) => tool.name);
  };
  const load = (...loadedTools: string[]) => {
    const value = fitLoadedTools(agent, { toolDiscovery: 'catalog-v2', loadedTools });
    live.observe('tools.load', undefined, value);
    ledger.push({
      runId: 'run',
      callId: 'load-' + ledger.length,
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
        result: { isError: false, value, content: [] }
      }
    });
    return value;
  };

  // The largest selected operation waits; the others still arrive with the first request.
  expect(request()).toEqual(['tools.load', 'calendar.read', 'slides.edit']);
  expect(live.omitted).toEqual(['slides.manual']);
  expect(load('records.a')).toEqual({ toolDiscovery: 'catalog-v2', loadedTools: ['records.a'] });
  request();
  live.touch('calendar.read');
  live.touch('slides.edit');
  // The least recently used definition leaves, and stays callable until the next request.
  expect(load('records.b')).toMatchObject({
    loadedTools: ['records.b'],
    releasedTools: ['records.a'],
    nextAction: expect.stringContaining('releasedTools')
  });
  expect(live.loaded('records.a')).toBe(true);
  // Parallel loads cannot remove or reload what the other one just decided.
  expect(load('records.a')).toMatchObject({ loadedTools: [], more: [{ name: 'records.a' }] });
  expect(live.growth()).toBeLessThan(1024);
  expect(request()).toEqual(['tools.load', 'calendar.read', 'slides.edit', 'records.b']);
  expect(live.loaded('records.a')).toBe(false);
  expect(load('records.a')).toMatchObject({ loadedTools: ['records.a'] });
  expect(request()).toContain('records.a');
  // Twenty exact names still share the same room.
  const bulk = load(...Array.from({ length: 20 }, (_, n) => 'bulk.read' + n));
  expect(bulk).toMatchObject({ hasMore: true, more: expect.any(Array) });
  expect((bulk.loadedTools as string[]).length + (bulk.more as object[]).length).toBe(20);
  expect(request()).toEqual(['tools.load', ...(bulk.loadedTools as string[])]);
  // An unrequested load takes free room only.
  expect(
    fitLoadedTools(agent, { toolDiscovery: 'catalog-v2', loadedTools: ['slides.edit'] }, true)
  ).toEqual({ toolDiscovery: 'catalog-v2', loadedTools: [] });
});

it('narrows the definition budget for a model with a small window', () => {
  const lookup = (name: string) => ({
    ...definition(name),
    parameters: { description: 'x'.repeat(10 * 1024) }
  });
  const visibility = new NativeToolVisibility(['a', 'b', 'c'], lookup);
  visibility.fitWithin(50 * 1024);
  expect(visibility.project(['a', 'b', 'c'].map(lookup))).toHaveLength(2);
  expect(visibility.omitted).toEqual(['c']);
});

it('guides setup only through the available searches, even without bound products', () => {
  expect(capabilityContexts([])).toEqual([]);
  const contexts = capabilityContexts([], undefined, undefined, new Set(['mcp.search']));
  expect(contexts.map((item) => item.name)).toEqual(['session_capabilities']);
  expect(contexts[0]?.text).toMatch(
    /mcp\.search.*setup.*enterprise administrator.*reviewRequests=true.*verify access/
  );
  expect(contexts[0]?.text).not.toContain('plugins.search');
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
    'skill-498',
    undefined,
    new Set(catalogSearchTools)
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
  expect(guidance?.text).toContain('plugins.search');
  const listed = catalogs.reduce(
    (sum, { text, name }) => sum + (JSON.parse(text)[name] as object[]).length,
    0
  );
  expect(guidance?.text).toContain(`${longSkills.length + 3 - listed} more are available`);
  expect(guidance?.text).toContain('tools.load');
  const [skills, mcp, plugins] = catalogs.map(({ text, name }) => JSON.parse(text)[name]);
  expect(skills[0]).toEqual({ name: 'skill-498', description: '详细说明'.repeat(24) });
  expect(skills).not.toHaveLength(longSkills.length);
  expect(mcp.map((row: { name: string }) => row.name)).toEqual(['other-reviews', 'reviews']);
  expect(plugins).toEqual([{ name: 'Notes', description: 'Read project notes' }]);
});

it('matches the other language of a skill and leaves the matching text out of the prompt', () => {
  const skill = (id: string, name: string, keywords?: string[]) => ({
    kind: 'skill' as const,
    id,
    name,
    description: '',
    ...(keywords ? { keywords } : {})
  });
  const [, listed] = capabilityContexts(
    [skill('a', '代码审查'), skill('b', '工作汇报', ['Work report', 'Write weekly reports'])],
    'Draft the weekly report'
  );
  expect(JSON.parse(listed!.text).available_skills).toEqual([
    { name: '工作汇报', description: '' },
    { name: '代码审查', description: '' }
  ]);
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
  const bound = boundProductSummaries(products, { tools: pins }, [operation]);
  expect(bound).toEqual([
    {
      kind: 'mcp',
      id: 'authorized-mcp',
      name: 'authorized-mcp',
      description: operation.description
    },
    { kind: 'plugin', id: 'notes', name: 'notes', description: 'notes' }
  ]);
  expect(searchableProducts(bound, new Set(['plugins.search']))).toEqual([]);
  expect(searchableProducts(bound, new Set(['tools.load', 'plugins.search']))).toEqual([bound[1]]);
  expect(boundProductSummaries(products, { tools: pins }, []).map((row) => row.id)).toEqual([
    'notes'
  ]);
});

it('brings the rest when a session with a fixed list repeats a load', () => {
  const large = (name: string) => ({ ...definition(name), description: 'x'.repeat(30_000) });
  const tools = new Map(['a.edit', 'b.edit'].map((name) => [name, large(name)]));
  const visibility = new NativeToolVisibility(
    [],
    (name) => tools.get(name),
    undefined,
    [],
    ['files.read']
  );
  const names = ['a.edit', 'files.read', 'b.edit'];
  const first = visibility.admit(names);
  expect(first.loaded).toEqual(['a.edit', 'files.read']);
  expect(first.refused).toMatchObject([{ name: 'b.edit' }]);
  visibility.observeDiscovery(
    'tools.load',
    { executionPin: { capability: 'tools.load' } },
    { toolDiscovery: 'catalog-v2', loadedTools: first.loaded }
  );
  expect(visibility.admit(names).loaded).toContain('b.edit');
});
