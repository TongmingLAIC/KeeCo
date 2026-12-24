import { describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import {
  catalogDetailKinds,
  catalogReadTool,
  catalogReadTools,
  catalogSearchTool,
  sessionCatalogRead,
  type SessionCatalogItem,
  type SessionCatalogQuery
} from '@keeco/contracts';
import { agentRuntimeTools, searchToolCatalog } from '@keeco/plugins/sessions';

const model: SessionCatalogItem = {
  kind: 'model',
  id: 'a.b',
  name: 'Shared name',
  description: '',
  status: 'ready',
  url: '/models',
  revision: 'r1'
};
const run = (tools: unknown[] = []) => ({ binding: { tools } }) as unknown as RunRecord;
function fixture(items: SessionCatalogItem[], denied = new Set<string>()) {
  const searchAssets = vi.fn(async (_run: RunRecord, _query: SessionCatalogQuery) => ({
    items,
    hasMore: false,
    unavailableSources: [] as string[]
  }));
  const filterDiscoverable = vi.fn(
    async (_run: RunRecord, ids: readonly string[]) => new Set(ids.filter((id) => !denied.has(id)))
  );
  const tools = agentRuntimeTools({
    store: { listCalls: async () => [] },
    catalog: {
      describeCapability: () => null,
      searchAssets,
      filterDiscoverable,
      liveSessionAssets: async () => [
        { kind: 'agent', id: 'another', name: model.name, description: '' }
      ]
    }
  });
  return {
    searchAssets,
    filterDiscoverable,
    tool: (id: string) => tools.find((t) => t.id === id)!
  };
}

describe('resource detail tools', () => {
  it.each(catalogDetailKinds)('binds %s and accepts only an exact, scoped ID', async (kind) => {
    const row = { ...model, kind };
    const { tool, searchAssets } = fixture([row]);
    const read = tool(catalogReadTool(kind));
    for (const extra of [
      { kind: 'skill' },
      { tenantId: 'elsewhere' },
      { query: '*' },
      { limit: 1 },
      { reviewRequests: true },
      { source: 'private' }
    ])
      expect(read.schema.safeParse({ id: row.id, ...extra }).success).toBe(false);
    expect(read.schema.safeParse({ id: row.id, offset: 1 }).success).toBe(
      ['mcp', 'plugin'].includes(kind)
    );
    expect(read.schema.safeParse({ id: '' }).success).toBe(false);
    await expect(read.run({ id: row.id, revision: row.revision }, run())).resolves.toMatchObject({
      items: [row],
      hasMore: false
    });
    expect(searchAssets.mock.calls[0]![1]).toEqual({
      kind,
      source: 'host',
      limit: 1,
      [sessionCatalogRead]: { id: row.id }
    });
  });

  it('rejects substitutions, ambiguous results, stale revisions and truncated pages', async () => {
    const { tool, searchAssets } = fixture([model]);
    const read = tool('model.read');
    for (const items of [
      [],
      [model, model],
      [{ ...model, id: 'a' }],
      [{ ...model, kind: 'agent' as const }]
    ]) {
      searchAssets.mockResolvedValueOnce({ items, hasMore: false, unavailableSources: [] });
      await expect(read.run({ id: model.id }, run())).resolves.toMatchObject({ items: [] });
    }
    searchAssets.mockResolvedValueOnce({ items: [model], hasMore: true, unavailableSources: [] });
    await expect(read.run({ id: model.id }, run())).resolves.toMatchObject({ items: [] });
    await expect(read.run({ id: model.id, revision: 'r0' }, run())).resolves.toMatchObject({
      items: [],
      revisionChanged: true
    });
  });

  it('offers an authorized versioned detail only for a focused result', async () => {
    const denied = new Set<string>();
    const { tool, searchAssets } = fixture([model], denied);
    const bound = run([{ capability: 'model.read' }]);
    const search = (input: Record<string, unknown>) => tool('model.search').run(input, bound);
    const query = { query: model.name };
    await expect(search(query)).resolves.toMatchObject({
      items: [
        {
          read: { tool: 'model.read', arguments: { id: model.id, source: 'host', revision: 'r1' } }
        }
      ]
    });
    for (const input of [{}, { query: '模型' }, { ...query, source: 'market' }])
      expect(await search(input)).not.toHaveProperty('items.0.read');
    searchAssets.mockResolvedValueOnce({
      items: [model, model],
      hasMore: false,
      unavailableSources: []
    });
    expect(await search(query)).not.toHaveProperty('items.0.read');
    searchAssets.mockResolvedValueOnce({
      items: [model, { ...model, id: 'second' }],
      hasMore: false,
      unavailableSources: []
    });
    expect(await search({ ...query, limit: 1 })).not.toHaveProperty('items.0.read');
    const disabled = { ...model, id: 'other', name: 'Other', status: 'disabled' as const };
    searchAssets.mockResolvedValueOnce({
      items: [disabled, model],
      hasMore: false,
      unavailableSources: []
    });
    const mixed = await search(query);
    expect(mixed).not.toHaveProperty('items.0.read');
    expect(mixed).toHaveProperty('items.1.read.arguments.id', model.id);
    denied.add('model.read');
    expect(await search(query)).not.toHaveProperty('items.0.read');
  });

  it.each(['mcp', 'plugin'] as const)(
    'offers %s details alongside operations under separate grants',
    async (kind) => {
      const denied = new Set<string>();
      const row = { ...model, kind };
      const { tool, searchAssets, filterDiscoverable } = fixture([row], denied);
      const read = catalogReadTool(kind);
      const operation = 'archive.index';
      const bound = run([
        { capability: read },
        {
          capability: operation,
          plugin: {
            installationId: row.id,
            ...(kind === 'mcp' ? { provider: { protocol: 'mcp' } } : {})
          }
        }
      ]);
      const search = () => tool(catalogSearchTool(kind)).run({ query: row.name }, bound);
      const use = { tool: 'tools.load', names: [operation] };
      await expect(search()).resolves.toMatchObject({
        items: [
          { use, read: { tool: read, arguments: { id: row.id, source: 'host', revision: 'r1' } } }
        ]
      });
      expect(filterDiscoverable.mock.calls.map(([, ids]) => ids)).toEqual([[operation, read]]);
      denied.add(read);
      const revoked = await search();
      expect(revoked).toMatchObject({ items: [{ use }] });
      expect(revoked).not.toHaveProperty('items.0.read');
      denied.clear();
      searchAssets.mockResolvedValueOnce({
        items: [{ ...row, status: 'disabled' }],
        hasMore: false,
        unavailableSources: []
      });
      const blocked = await search();
      expect(blocked).toMatchObject({
        items: [{ setup: 'enable' }],
        nextAction: expect.stringContaining('no read')
      });
      expect(blocked).not.toHaveProperty('items.0.read');
      expect(blocked).not.toHaveProperty('items.0.use');
    }
  );

  it('pages admitted operations under the sealed provider and rechecks withdrawals', async () => {
    const id = model.id;
    const names = Array.from({ length: 10 }, (_, i) => 'remote.' + i);
    const denied = new Set([names[0]!]);
    const bound = run(
      [...names, 'bundle.read'].map((capability) => ({
        capability,
        plugin: {
          installationId: id,
          ...(capability.startsWith('remote.') ? { provider: { protocol: 'mcp' } } : {})
        }
      }))
    );
    const toolCatalog = [...names, 'bundle.read'].map((name) => ({
      id: name,
      capabilityId: name,
      description: 'fetch',
      inputSchema: {
        type: 'object',
        required: ['target'],
        properties: { target: { type: 'string', default: 'hidden' } }
      }
    }));
    const { tool } = fixture([{ ...model, kind: 'mcp' }], denied);
    const read = (offset: number) =>
      tool('mcp.read').run({ id, offset }, bound, undefined, { callId: 'read', toolCatalog });
    const first = await read(0);
    expect(first).toMatchObject({
      items: [{ detail: { nextOffset: 8 }, use: { tool: 'tools.load', names: names.slice(1, 9) } }]
    });
    expect(first).toHaveProperty('items.0.detail.operations.0', {
      name: names[1],
      description: 'fetch',
      parameters: ['target'],
      required: ['target']
    });
    expect(JSON.stringify(first)).not.toContain('hidden');
    expect(await read(8)).toMatchObject({ items: [{ use: { names: names.slice(9) } }] });
    names.forEach((name) => denied.add(name));
    expect(await read(0)).toMatchObject({ items: [{ detail: { operations: [] } }] });
    expect(await read(0)).not.toHaveProperty('items.0.use');
  });

  it('finds focused read operations without including them in unrelated searches', () => {
    const tools = catalogReadTools.map((id) => ({ id }));
    for (const id of catalogReadTools)
      expect(searchToolCatalog(tools, { query: id }).loadedTools).toContain(id);
    expect(searchToolCatalog(tools, { query: '模型详情' }).loadedTools).toEqual(['model.read']);
    expect(searchToolCatalog(tools, { query: 'inspect workflow' }).loadedTools).toEqual([
      'workflow.read'
    ]);
    expect(searchToolCatalog(tools, { query: 'write spreadsheet' }).loadedTools).toEqual([]);
  });
});
