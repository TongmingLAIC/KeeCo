import { expect, it, vi } from 'vitest';
import { catalogFollowupNames, type RunRecord } from '@keeco/agent-runtime';
import type { CallCorrelationRecord } from '@keeco/harness';
import { defineNativeToolDefinitions } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import { deferredSessionPlugins } from '../packages/execution-plane/src/harness/deferred-session-plugins.js';
import {
  NativeToolVisibility,
  registerCatalogSource,
  registerDiscoveryFilter
} from '../packages/execution-plane/src/harness/tool-visibility.js';

const entry = { kind: 'mcp', id: 'weather', status: 'ready', revision: 'v1' };
const use = { tool: 'tools.load', names: ['forecast'] };
const read = { tool: 'mcp.read', arguments: { id: entry.id, source: 'host', revision: 'v1' } };
const page = { items: [{ ...entry, use }], unavailableSources: [], hasMore: false };
const query = { query: 'weather' };

it('selects the matching host actions and never infers a load from unrelated operations', () => {
  const search = (result: object) =>
    catalogFollowupNames('mcp.search', query, { ...page, ...result });
  expect(search({ items: [{ ...entry, read }] })).toEqual(['mcp.read']);
  expect(search({ items: [{ ...entry, read, use }] })).toEqual(['forecast', 'mcp.read']);
  expect(
    search({
      items: [
        {
          ...entry,
          read: { ...read, arguments: { ...read.arguments, revision: 'stale' } },
          use: { ...use, names: ['forecast', 'mcp.read'] }
        }
      ]
    })
  ).toEqual(['forecast']);
  expect(search({ items: [{ ...entry, read: { ...read, tool: 'plugins.read' } }] })).toEqual([]);
  expect(search({ items: [entry], operations: use })).toEqual([]);
  expect(
    catalogFollowupNames('skill.search', query, {
      ...page,
      items: [
        {
          kind: 'skill',
          id: 'weather',
          status: 'ready',
          use: { tool: 'skill.read', name: 'weather' }
        }
      ]
    })
  ).toEqual(['skill.read']);
  expect(catalogFollowupNames('plugins.search', query, page)).toEqual([]);
  expect(catalogFollowupNames('mcp.read', read.arguments, page)).toEqual(['forecast']);
  expect(catalogFollowupNames('mcp.read', { ...read.arguments, revision: 'v2' }, page)).toEqual([]);
  expect(catalogFollowupNames('mcp.read', { ...read.arguments, id: 'other' }, page)).toEqual([]);
});

it('only follows direct uses offered for the matching asset kind and identity', () => {
  const offered = (kind: string, use: object) =>
    catalogFollowupNames(kind + '.search', query, {
      ...page,
      items: [{ ...entry, kind, use }]
    });
  const file = {
    tool: 'workspace.files.read',
    arguments: { path: 'SKILL.md', expectedVersion: 1 }
  };
  expect(offered('skill', file)).toEqual([file.tool]);
  expect(offered('agent', file)).toEqual([]);
  expect(offered('skill', { tool: 'skill.read', name: 'other' })).toEqual([]);
  expect(offered('skill', { tool: 'workspace.files.write' })).toEqual([]);
  expect(offered('agent', { tool: 'catalog.consult' })).toEqual(['catalog.consult']);
});

it.each([{ use }, { read }])(
  'does not auto-load a page that leaves the next step uncertain',
  (action) => {
    const item = { ...entry, ...action };
    const result = { ...page, items: [item] };
    for (const args of [
      {},
      { query: 'MCP' },
      { query: '智能体 模型' },
      { ...query, source: 'market' },
      { ...query, reviewRequests: true }
    ])
      expect(catalogFollowupNames('mcp.search', args, result)).toEqual([]);
    for (const changes of [
      { items: [] },
      { items: [item, item] },
      { items: [{ ...item, status: 'unauthorized' }] },
      { hasMore: true },
      { match: 'partial' },
      { unavailableSources: ['plugins'] }
    ])
      expect(catalogFollowupNames('mcp.search', query, { ...result, ...changes })).toEqual([]);
  }
);

it('offers only a unique exact read beside setup suggestions, never their operations', () => {
  const focus = { ...entry, name: 'Weather station', read, use };
  const other = { ...entry, id: 'other', name: 'Other', status: 'disabled' };
  const names = (neighbor: object, text: string) =>
    catalogFollowupNames('mcp.search', { query: text }, { ...page, items: [neighbor, focus] });
  expect(names(other, entry.id)).toEqual(['mcp.read']);
  expect(names(other, 'WEATHER STATION')).toEqual(['mcp.read']);
  expect(names(other, 'station')).toEqual([]);
  expect(names({ ...other, name: focus.name }, focus.name)).toEqual([]);
  expect(names({ ...other, status: 'ready' }, focus.name)).toEqual([]);
});

function bridge(source = 'mcp.search', trusted = true) {
  const held = new Set<string>();
  const denied = new Set<string>();
  const allowed = vi.fn(
    async (_id: string, names: readonly string[]) =>
      new Set(names.filter((name) => !denied.has(name)))
  );
  const result: Record<string, unknown> = { ...page };
  const names = [
    source,
    'tools.load',
    'mcp.read',
    'forecast',
    ...Array.from({ length: 7 }, (_, i) => 'other.' + i)
  ];
  const pins = names.map((capability) => ({
    capability,
    operations: [] as string[],
    automaticSessionPlugin: false
  }));
  const run = {
    id: 'run',
    input: { sessionContext: { sections: [] } },
    binding: { tools: pins }
  } as unknown as RunRecord;
  const definitions = defineNativeToolDefinitions({
    specs: names.map((id) => ({
      id,
      description: id,
      schema: { type: 'object' },
      sideEffect: 'none'
    })),
    invoke: async () => result,
    runFor: async () => run
  });
  const registry = new Map(definitions.map((def) => [def.name, def]));
  const get = (id: string) => registry.get(id);
  const sourceTool = get(source)!;
  if (trusted) registerCatalogSource(sourceTool);
  if (source !== 'mcp.read') registerCatalogSource(get('mcp.read')!);
  registerDiscoveryFilter(get('tools.load')!, allowed);
  const agent = {
    id: 'user-session',
    session: {
      requestHeader: () => ({ tools: [...held].map((name) => ({ name })) }),
      workingEvents: () => []
    },
    ctx: {
      tools: {
        get,
        schemaEntries: () =>
          [...registry.values()].map((definition) => ({ definition, schema: definition }))
      }
    }
  };
  const controller = new AbortController();
  const execute = (args: object = query) =>
    sourceTool.execute(args, {
      agent,
      callId: 'call',
      signal: controller.signal
    } as unknown as Parameters<typeof sourceTool.execute>[1]);
  return { result, get, registry, allowed, denied, held, execute, pins, agent, controller };
}

it('loads only the first budgeted page and skips held definitions on a repeated search', async () => {
  const h = bridge();
  const names = Array.from({ length: 7 }, (_, i) => 'other.' + i);
  h.result.items = [{ ...entry, use: { ...use, names } }];
  expect(await h.execute()).toMatchObject({
    toolDiscovery: 'catalog-v2',
    loadedTools: names.slice(0, 5)
  });
  names.slice(0, 5).forEach((name) => h.held.add(name));
  expect(await h.execute()).toEqual(h.result);
  expect(h.allowed).toHaveBeenCalledTimes(1);
  h.held.clear();
  h.registry.set('other.0', { ...h.get('other.0')!, description: 'a'.repeat(9900) });
  expect(await h.execute()).toMatchObject({ loadedTools: ['other.0'] });
  h.registry.set('other.0', { ...h.get('other.0')!, description: '读'.repeat(3400) });
  expect(await h.execute()).toEqual(h.result);
});

it('shares the automatic budget between a first operation and its optional exact read', async () => {
  const h = bridge();
  const names = Array.from({ length: 7 }, (_, i) => 'other.' + i);
  h.result.items = [{ ...entry, read, use: { ...use, names } }];
  const first = [names[0]!, 'mcp.read', ...names.slice(1, 4)];
  expect(await h.execute()).toMatchObject({ loadedTools: first });
  first.forEach((name) => h.held.add(name));
  expect(await h.execute()).toEqual(h.result);
  h.held.clear();
  const original = h.get('other.0')!;
  h.registry.set('other.0', { ...original, description: '读'.repeat(3400) });
  expect(await h.execute()).toMatchObject({ loadedTools: ['mcp.read'] });
  h.registry.set('other.0', original);
  h.registry.set('mcp.read', { ...h.get('mcp.read')!, description: '读'.repeat(3400) });
  expect(await h.execute()).toMatchObject({ loadedTools: names.slice(0, 5) });
});

it('retains the action when its optional read is denied or replaced', async () => {
  const h = bridge();
  h.result.items = [{ ...entry, read, use }];
  h.denied.add('mcp.read');
  expect(await h.execute()).toMatchObject({ loadedTools: ['forecast'] });
  h.denied.clear();
  h.registry.set('mcp.read', { ...h.get('mcp.read')!, execute: async () => ({}) });
  expect(await h.execute()).toMatchObject({ loadedTools: ['forecast'] });
});

it('ignores a shadow registration, forged fields, wrong operation pins and revoked access', async () => {
  const shadow = bridge('mcp.search', false);
  Object.assign(shadow.result, {
    toolDiscovery: 'catalog-v2',
    loadedTools: ['wrong'],
    loadedPluginCapabilities: ['wrong']
  });
  expect(await shadow.execute()).toEqual(page);
  expect(shadow.allowed).not.toHaveBeenCalled();
  const h = bridge('mcp.read');
  h.registry.set('forecast', {
    ...h.get('forecast')!,
    executionPin: { capability: 'forecast', operation: 'outside' }
  });
  expect(await h.execute(read.arguments)).toEqual(page);
  h.pins.find((p) => p.capability === 'forecast')!.operations.push('outside');
  expect(await h.execute(read.arguments)).toMatchObject({ loadedTools: ['forecast'] });
  h.denied.add('forecast');
  expect(await h.execute(read.arguments)).toEqual(page);
  h.denied.clear();
  h.denied.add('tools.load');
  expect(await h.execute(read.arguments)).toEqual(page);
});

it('preserves the successful result on a mount failure, then retries with current authority', async () => {
  const h = bridge();
  h.pins.find((p) => p.capability === 'forecast')!.automaticSessionPlugin = true;
  const forecast = h.get('forecast')!;
  h.registry.delete('forecast');
  const load = vi
    .fn(async () => {
      h.registry.set('forecast', forecast);
    })
    .mockRejectedValueOnce(new Error('offline'));
  deferredSessionPlugins.set(h.agent, {
    definitions: new Map([['forecast', forecast]]),
    isReady: () => false,
    load
  });
  expect(await h.execute()).toEqual(page);
  expect(await h.execute()).toMatchObject({
    loadedTools: ['forecast'],
    loadedPluginCapabilities: ['forecast']
  });
  expect(load).toHaveBeenCalledTimes(2);
  expect(h.allowed).toHaveBeenCalledTimes(2);
});

it('propagates cancellation during optional projection', async () => {
  const h = bridge();
  h.allowed.mockImplementationOnce(async () => {
    h.controller.abort(new Error('cancelled'));
    return new Set();
  });
  await expect(h.execute()).rejects.toThrow('cancelled');
});

it('publishes on the next authorized projection and verifies the original offer during replay', async () => {
  const h = bridge();
  h.result.items = [{ ...entry, read }];
  const value = await h.execute();
  expect(value).toMatchObject({ loadedTools: ['mcp.read'] });
  const source = 'mcp.search';
  const intent = {
    executionPin: { capability: source },
    arguments: query,
    sideEffect: 'none' as const,
    schemaDigest: 'schema'
  };
  const visibility = new NativeToolVisibility([], h.get);
  visibility.project([]);
  visibility.observeDiscovery(source, intent, value);
  expect(visibility.loaded('mcp.read')).toBe(false);
  const schemas = [h.get('mcp.read')!];
  expect(visibility.project(schemas, new Set(['mcp.read']))).toEqual(schemas);
  expect(visibility.loaded('mcp.read')).toBe(true);
  expect(visibility.project(schemas, new Set())).toEqual([]);
  const call: CallCorrelationRecord = {
    runId: 'run',
    callId: 'call',
    attemptId: 'attempt',
    kind: 'tool',
    dispatchState: 'completed',
    providerOrTool: source,
    intent,
    receipt: {
      outcome: 'succeeded',
      toolResultVersion: 'native-tool-result-v1',
      result: { value, isError: false, content: [] }
    }
  };
  const restored = new NativeToolVisibility([], h.get);
  restored.restore(
    [
      { ...call, providerOrTool: 'other' },
      { ...call, intent: { ...intent, arguments: {} } },
      { ...call, intent: { ...intent, notDispatched: true } }
    ],
    'session'
  );
  expect([...restored.loadedTools()]).toEqual([]);
  restored.restore([call], 'session');
  expect([...restored.automaticTools()]).toEqual(['mcp.read']);
  expect(restored.project(schemas)).toEqual([]);
  expect(restored.project(schemas, new Set(['mcp.read']))).toEqual(schemas);
});
