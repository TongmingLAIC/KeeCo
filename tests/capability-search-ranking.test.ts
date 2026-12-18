import { describe, expect, it, vi } from 'vitest';
import type { ModelToolSpec, RunRecord } from '@keeco/agent-runtime';
import {
  rankSessionCatalog,
  type SessionCatalogItem,
  type SessionCatalogQuery
} from '@keeco/contracts';
import { agentRuntimeTools, searchToolCatalog } from '@keeco/plugins/sessions';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import { createSessionCatalog } from '../apps/api/src/session-catalog.js';

const manual =
  'Reference manual. ' +
  'How to create, inspect, share and publish a document in every supported format. '.repeat(14);
const operations = [
  { id: 'office.export', description: 'Export a document to a file.' },
  { id: 'office.create', description: 'Create a document.' },
  { id: 'office.inspect', description: 'Inspect a document.' },
  { id: 'notes.manual', description: manual },
  { id: 'wiki.page', description: 'Share a document.' },
  { id: 'browser.open', description: 'Open a web page.' }
];
const load = (query: string, limit?: number, loaded?: string[]) =>
  searchToolCatalog(
    operations,
    { query, ...(limit ? { limit } : {}) },
    loaded ? { loaded: new Set(loaded) } : {}
  ).loadedTools;

describe('operation search', () => {
  it('keeps the requested object ahead of unrelated suffixes and loaded alternatives', () => {
    const catalog = [
      { id: 'device.maps.search', description: '搜索地点' },
      { id: 'device.notification.schedule', description: 'Use alarm.set for alarms.' },
      { id: 'device.contact.create' },
      { id: 'device.calendar.create' },
      { id: 'device.photo.save', description: '保存照片' },
      { id: 'device.photos.read', description: '查找相册中的照片' },
      { id: 'device.alarm.set', description: '设置闹钟' },
      { id: 'device.reminder.create' }
    ];
    for (const [query, first] of [
      ['搜索图片 照片 search photos', 'device.photos.read'],
      ['photo search', 'device.photos.read'],
      ['device search photos', 'device.photos.read'],
      ['create alarm clock wake up', 'device.alarm.set'],
      ['set alarm reminder schedule', 'device.alarm.set']
    ] as const) {
      for (const tools of [catalog, catalog.toReversed()]) {
        const { loadedTools } = searchToolCatalog(tools, { query });
        expect(loadedTools[0]).toBe(first);
        expect(loadedTools).not.toContain('device.maps.search');
        expect(loadedTools).not.toContain('device.notification.schedule');
      }
    }
    expect(
      searchToolCatalog(
        catalog,
        { query: 'create alarm', limit: 20 },
        {
          loaded: new Set(['device.alarm.set'])
        }
      ).loadedTools
    ).toEqual(['device.alarm.set']);
    expect(searchToolCatalog(catalog, { query: 'create reminders' }).loadedTools[0]).toBe(
      'device.reminder.create'
    );
  });

  it('requires independent purpose evidence before expanding a multiword query', () => {
    const tools = [
      { id: 'meeting.notes.update' },
      { id: 'device.timer.start' },
      ...Array.from({ length: 22 }, (_, i) => ({
        id: 'example' + i + '.read',
        inputSchema: { properties: { at: { format: 'date-time' } } }
      }))
    ];
    for (const query of [
      'current date time timezone clock now',
      'current time now timezone clock read',
      '查询时间日期 now time'
    ]) {
      expect(searchToolCatalog(tools, { query, limit: 20 }).loadedTools).toEqual([]);
    }
    for (const query of ['date', 'up', 'time'])
      expect(searchToolCatalog(tools.slice(0, 2), { query }).loadedTools).toEqual([]);
    expect(
      searchToolCatalog(
        [...tools, { id: 'example.clock.read', description: 'Current time and timezone' }],
        { query: 'current date time timezone clock now', limit: 20 }
      ).loadedTools
    ).toEqual(['example.clock.read']);
  });

  it('distinguishes localized objects from shared actions even on a subsequent search', () => {
    const catalog = [
      { id: 'places.search', description: '搜索地点。' },
      { id: 'photos.read', description: '搜索相册中的图片和照片。' },
      { id: 'records.export', description: '导出记录。' },
      { id: 'billing.download', description: '导出本月账单。' }
    ];
    for (const [query, target] of [
      ['搜索图片 照片', 'photos.read'],
      ['搜索地点', 'places.search'],
      ['导出账单', 'billing.download']
    ] as const) {
      expect(
        searchToolCatalog(catalog, { query, limit: 10 }, { loaded: new Set([target]) }).loadedTools
      ).toEqual([target]);
    }
    expect(searchToolCatalog(catalog, { query: '搜索' }).loadedTools).toContain('places.search');
  });

  it('reaches an English operation name from an everyday Chinese action word', () => {
    expect(load('导出')).toEqual(['office.export']);
    expect(load('打开网页')).toEqual(['browser.open']);
  });

  it('finds an installed MCP recall operation from its purpose without a service name', async () => {
    const recall = {
      id: 'mcp.opaque.first',
      capabilityId: 'plugin.approved-memory',
      operation: 'memory_recall'
    };
    const unbound = { ...recall, id: 'mcp.opaque.other', capabilityId: 'plugin.other-memory' };
    const catalog = [
      { id: 'local.paths.search', description: 'Find files by path.' },
      { ...recall, id: 'mcp.opaque.save', operation: 'memory_save' },
      unbound,
      recall
    ];
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) => new Set(ids)
    );
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, filterDiscoverable }
    }).find(({ id }) => id === 'tools.load')!;
    const run = {
      binding: {
        tools: [
          { capability: 'local.paths.search' },
          { capability: recall.capabilityId, automaticSessionPlugin: true }
        ]
      }
    } as unknown as RunRecord;
    const { loadedTools } = await tool.run(
      tool.schema.parse({ query: '检索记忆' }),
      run,
      undefined,
      {
        callId: 'search',
        toolCatalog: catalog
      }
    );
    expect(loadedTools).toMatchObject(expect.arrayContaining([recall.id]));
    expect(Array.isArray(loadedTools) && loadedTools[0]).toBe(recall.id);
    expect(loadedTools).not.toContain(unbound.id);
    expect(loadedTools).not.toContain('mcp.opaque.save');
    expect(filterDiscoverable).toHaveBeenCalledWith(
      run,
      expect.arrayContaining([recall.id]),
      expect.any(Map)
    );
  });

  it('ranks a declared purpose above an incidental translated action', () => {
    const tools = [
      { id: 'records.create', description: 'Create a record.' },
      { id: 'documents.inspect', description: '查阅已有文档的内容和版本。Read a document.' }
    ];
    expect(searchToolCatalog(tools, { query: '查阅已经创建的文档' }).loadedTools[0]).toBe(
      'documents.inspect'
    );
  });

  it('loads what fits the purpose and widens only when a limit is stated', () => {
    // "file" is rare in this catalog and "document" is common: only the operation
    // matching both clears the relevance floor.
    expect(load('document file')).toEqual(['office.export']);
    expect(load('document file', 5)).toEqual(
      expect.arrayContaining(['office.export', 'office.create', 'office.inspect'])
    );
  });

  it('ranks a short declaration above a manual that mentions every word', () => {
    // Both match "share" in prose only, and the manual comes first in the catalog.
    expect(manual.length).toBeGreaterThan(1000);
    expect(load('share', 5)).toEqual(['wiki.page', 'notes.manual']);
  });

  it('does not spend a slot on a definition the Run already holds', () => {
    expect(load('document', 2)).toContain('office.export');
    const next = load('document', 2, ['office.export']);
    expect(next).toHaveLength(2);
    expect(next).not.toContain('office.export');
    // With nothing new to offer, the held definition is still the answer.
    expect(load('export', undefined, ['office.export'])).toEqual(['office.export']);
  });

  it('bounds default definition bytes while honoring explicit names and limits', () => {
    const tools = Array.from({ length: 6 }, (_, n) => ({
      id: 'records.read' + n,
      description: 'Read records.',
      inputSchema: { description: 'a'.repeat(5000) }
    }));
    expect(searchToolCatalog(tools, { query: 'records' }).loadedTools).toHaveLength(1);
    expect(searchToolCatalog(tools, { query: 'records', limit: 3 }).loadedTools).toHaveLength(3);
    expect(
      searchToolCatalog(tools, { names: tools.map((tool) => tool.id) }).loadedTools
    ).toHaveLength(6);
    tools[0]!.inputSchema.description = 'a'.repeat(20000);
    expect(searchToolCatalog(tools, { query: 'records' }).loadedTools).toEqual([tools[0]!.id]);
  });

  it('keeps an explicitly named operation ahead of preparation when owners share that name', () => {
    const tools = [
      { id: 'office.themes', description: '创建 PPT 幻灯片 presentation themes.' },
      { id: 'office.templates', description: '创建 PPT 幻灯片 presentation templates.' },
      {
        id: 'office.create',
        description: 'Create a PPT presentation.',
        inputSchema: { description: 'a'.repeat(11000) }
      },
      { id: 'project.create', description: 'Create a project.' }
    ];
    expect(
      searchToolCatalog(tools, { query: '创建 PPT 幻灯片 presentation create' }).loadedTools
    ).toEqual(['office.create']);
  });
});

describe('tools.load authorization', () => {
  it('bounds fuzzy loads after authorization without clipping explicit names or nested inventories', async () => {
    const names = Array.from({ length: 5 }, (_, i) => 'device.library.read' + i);
    const catalog = [...names, 'device.library2.read', 'device.maps.read'].map((id) => ({ id }));
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        maxSearchTools: 3,
        describeCapability: () => null,
        filterDiscoverable: async (_run, ids) => new Set(ids.filter((id) => id !== names[0]))
      }
    }).find((t) => t.id === 'tools.load')!;
    const run = {
      binding: { tools: catalog.map((t) => ({ capability: t.id })) }
    } as unknown as RunRecord;
    const invoke = (input: Record<string, unknown>) =>
      tool.run(tool.schema.parse(input), run, undefined, {
        callId: 'search',
        toolCatalog: catalog
      });
    const available = names.slice(1);
    for (const limit of [undefined, 2, 20]) {
      expect(await invoke({ query: 'library', limit })).toMatchObject({
        loadedTools: available.slice(0, Math.min(3, limit ?? 3)),
        hasMore: true
      });
    }
    expect(await invoke({ names: available })).toMatchObject({
      loadedTools: available,
      hasMore: false
    });
    expect(await invoke({ module: 'device.library' })).toEqual({
      module: 'device.library',
      operations: available
    });
  });

  const tools = [
    { id: 'records.export', description: 'Export a document to a file.' },
    {
      id: 'records.view',
      description: 'View a diagram.',
      inputSchema: { properties: { file: { type: 'string' } } }
    }
  ];
  it('loads a declared MCP operation by its short name within the live binding', async () => {
    const first = {
      id: 'linkeemem_memory_save_a',
      capabilityId: 'plugin.memory-a',
      operation: 'memory_save'
    };
    const second = {
      id: 'linkeemem_memory_save_b',
      capabilityId: 'plugin.memory-b',
      operation: first.operation
    };
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) => new Set(ids)
    );
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, filterDiscoverable }
    }).find((tool) => tool.id === 'tools.load')!;
    const invoke = (names: string[], bound = [first]) =>
      tool.run(
        tool.schema.parse({ names }),
        {
          binding: { tools: bound.map((row) => ({ capability: row.capabilityId })) }
        } as unknown as RunRecord,
        undefined,
        { callId: 'search', toolCatalog: [first, second] }
      );

    expect(await invoke([first.operation])).toMatchObject({ loadedTools: [first.id] });
    expect(filterDiscoverable).toHaveBeenLastCalledWith(
      expect.anything(),
      [first.id],
      expect.any(Map)
    );
    await expect(invoke([first.operation], [first, second])).rejects.toThrow(
      'ambiguous short name'
    );
    filterDiscoverable.mockImplementation(
      async (_run, ids) => new Set(ids.filter((id) => id === second.id))
    );
    await expect(invoke([first.operation])).rejects.toThrow('Only tools currently available');
    expect(await invoke([second.id], [first, second])).toMatchObject({ loadedTools: [second.id] });
  });

  it('keeps the original relevance floor after a denied top match', async () => {
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) =>
        new Set(ids.filter((id) => id === 'records.view'))
    );
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, filterDiscoverable }
    }).find((tool) => tool.id === 'tools.load')!;
    const run = {
      binding: { tools: tools.map(({ id }) => ({ capability: id })) }
    } as unknown as RunRecord;
    const invoke = (limit?: number) =>
      tool.run(tool.schema.parse({ query: 'document file', limit }), run, undefined, {
        callId: 'search',
        toolCatalog: tools
      });
    expect(await invoke()).toMatchObject({ loadedTools: [], hasMore: false });
    expect(filterDiscoverable.mock.calls.flatMap(([, ids]) => ids)).toEqual(['records.export']);
    expect(await invoke(1)).toMatchObject({ loadedTools: ['records.view'] });
  });
});

describe('product search', () => {
  const rows = [
    {
      kind: 'plugin' as const,
      id: 'klein',
      name: 'Klein',
      description: '录制并回放网站操作',
      status: 'ready' as const,
      keywords: ['网页自动化', 'Web automation']
    },
    {
      kind: 'plugin' as const,
      id: 'office',
      name: 'KeeCo Office',
      description: '创建和修改文档、演示文稿',
      status: 'ready' as const
    },
    {
      kind: 'skill' as const,
      id: 'writer',
      name: '写作',
      description: '润色文字',
      status: 'setup-required' as const
    }
  ];
  const ids = (query?: string) => {
    const ranked = rankSessionCatalog(rows, query);
    return { match: ranked.match, ids: ranked.rows.map((row) => row.id) };
  };

  it('finds a product by its declared tags and its name in the other locale', () => {
    expect(ids('自动化')).toEqual({ match: 'all', ids: ['klein'] });
    expect(ids('web automation')).toEqual({ match: 'all', ids: ['klein'] });
  });

  it('lists the kind when the query names the kind itself', () => {
    expect(ids('插件')).toEqual({ match: 'all', ids: ['office', 'klein'] });
    expect(ids()).toEqual({ match: 'all', ids: ['office', 'klein', 'writer'] });
  });

  it('reports rows sharing only some words as partial instead of returning nothing', () => {
    expect(ids('演示文稿 导出')).toEqual({ match: 'partial', ids: ['office'] });
    expect(ids('zzz')).toEqual({ match: 'partial', ids: [] });
  });
});

describe('catalog.search', () => {
  const product = {
    kind: 'plugin',
    id: 'ready-plugin',
    name: 'Example',
    description: '',
    status: 'ready',
    providerKey: '@example/plugin',
    nativeOperations: ['example.export'],
    url: '/market'
  } as const;
  const searchAssets = vi.fn(async (_run: RunRecord, query: { query?: string | undefined }) => ({
    // "similar" stands for a query the host can only match approximately.
    items: !query.query || query.query.includes('similar') ? [product] : [],
    hasMore: false,
    unavailableSources: [],
    ...(query.query?.includes('similar') ? { match: 'partial' as const } : {})
  }));
  const search = agentRuntimeTools({
    store: { listCalls: async () => [] },
    catalog: { describeCapability: () => null, searchAssets }
  }).find((tool) => tool.id === 'catalog.search')!;
  const run = {
    id: 'run-1',
    input: {
      principal: { subject: { kind: 'user', id: 'user-1' }, accountAuthentication: 'user-1' }
    },
    binding: { tools: [{ capability: 'example.export' }, { capability: 'browser.open' }] }
  } as unknown as RunRecord;
  const invoke = (query: string) => search.run(search.schema.parse({ query }), run);

  it('offers only the verified review page and no request data when helping an administrator', async () => {
    const reviewUrl = '/console/resource-grants?tid=tenant&requests=pending';
    const lookup = vi
      .fn()
      .mockResolvedValue({ reviewUrl, items: [], hasMore: false, unavailableSources: [] });
    const live = vi.fn();
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, searchAssets: lookup, liveSessionAssets: live }
    }).find((entry) => entry.id === 'catalog.search')!;
    expect(tool.sideEffect).toBe('none');
    const input = tool.schema.parse({ reviewRequests: true });
    expect(await tool.run(input, run)).toMatchObject({
      items: [],
      reviewUrl,
      nextAction: expect.stringContaining('explicitly approve or reject')
    });
    lookup.mockResolvedValueOnce({ items: [], hasMore: false, unavailableSources: [] });
    expect(await tool.run(input, run)).not.toHaveProperty('reviewUrl');
    expect(live).not.toHaveBeenCalled();
  });

  const rankedCatalog = (
    rows: SessionCatalogItem[],
    tools: ModelToolSpec[],
    options: {
      moduleForCapability?: (id: string) => string | undefined;
      filterDiscoverable?: (run: RunRecord, ids: readonly string[]) => Promise<ReadonlySet<string>>;
      liveSessionAssets?: () => Promise<readonly (SessionCatalogItem & { kind: 'skill' })[]>;
    } = {}
  ) => {
    const tool = agentRuntimeTools({
      ...(options.moduleForCapability ? { moduleForCapability: options.moduleForCapability } : {}),
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        async searchAssets(_run, query) {
          const ranked = rankSessionCatalog(rows, query.query);
          return {
            items: ranked.rows.slice(0, query.limit),
            hasMore: ranked.rows.length > query.limit,
            unavailableSources: [],
            ...(ranked.match === 'partial' && ranked.rows.length ? { match: 'partial' } : {})
          };
        },
        ...options
      }
    }).find((tool) => tool.id === 'catalog.search')!;
    const bound = {
      ...run,
      binding: { tools: tools.map(({ id }) => ({ capability: id })) }
    } as unknown as RunRecord;
    return (input: Partial<SessionCatalogQuery>) =>
      tool.run(tool.schema.parse(input), bound, undefined, {
        callId: 'catalog-search',
        toolCatalog: tools
      });
  };

  it('leads a purpose no product text matches to the product that owns the fitting operation', async () => {
    await expect(invoke('export')).resolves.toMatchObject({
      match: 'operations',
      items: [{ id: 'ready-plugin', use: { tool: 'tools.load', names: ['example.export'] } }],
      nextAction: expect.stringContaining('tools.load')
    });
  });

  it('offers a built-in operation by name when no product owns it', async () => {
    const result = await invoke('browser');
    expect(result).toMatchObject({
      match: 'operations',
      items: [],
      operations: { tool: 'tools.load', names: ['browser.open'] }
    });
  });

  it('distinguishes an installed product awaiting an enterprise grant from usable alternatives', async () => {
    const catalog = createSessionCatalog({
      allowed: async () => true,
      canManageGrants: async (actor) => actor.userId === 'administrator',
      plugins: async () => [
        {
          actions: [],
          schemaVersion: 'keeco.plugin.display/v4',
          release: null,
          sessionModule: {
            name: '@keeco/plugins/documents',
            entryId: 'keeco-office',
            capabilities: ['office.use'],
            inject: [],
            provide: [],
            configurable: false
          },
          product: {
            sourceNamespace: 'bundled',
            packageKey: 'office',
            name: 'Office',
            summary: '',
            publisher: 'KeeCo',
            publisherOrigin: 'first-party',
            distributionSource: 'bundled',
            delivery: 'builtin-static',
            sceneTags: [],
            contracts: []
          },
          context: {
            kind: 'enterprise',
            health: 'available',
            installation: 'installed',
            admission: 'session_unavailable',
            admissionReason: 'enterprise_grant_required'
          }
        }
      ],
      skills: vi.fn(),
      agents: () => null,
      community: async () => null
    });
    const query = { kind: 'plugin', query: 'Office', source: 'host', limit: 8 } as const;
    const { items } = await catalog({ tenantId: 'tenant', userId: 'member' }, query);
    expect(items[0]).not.toHaveProperty('grantUrl');
    const find = rankedCatalog([...items, product], [{ id: 'example.export' }]);
    const result = await find({ kind: 'plugin' });
    expect(result).toMatchObject({
      items: [
        { id: product.id, use: { tool: 'tools.load', names: ['example.export'] } },
        {
          id: 'office',
          status: 'unauthorized',
          setup: 'contact-admin',
          admissionReason: 'enterprise_grant_required',
          url: '/market/plugins?plugin=%40keeco%2Fplugins%2Fdocuments'
        }
      ],
      nextAction: expect.stringContaining('enterprise administrator')
    });
    expect(result).not.toHaveProperty('items.1.use');
    expect(result.nextAction).toContain('request card');
    expect(await find({ limit: 1 })).not.toHaveProperty('nextAction');
    const admin = await catalog({ tenantId: 'tenant', userId: 'administrator' }, query);
    expect(await rankedCatalog(admin.items, [])(query)).toMatchObject({
      items: [
        {
          status: 'unauthorized',
          setup: 'manage-grant',
          grantUrl: '/console/resource-grants?tid=tenant&kind=Plugin&q=Office'
        }
      ]
    });
  });

  it('gives one verified remedy per blocked resource without offering its tools', async () => {
    const rows: SessionCatalogItem[] = [
      { ...product, kind: 'plugin', id: 'a', status: 'disabled' },
      { ...product, kind: 'skill', id: 'b', status: 'not-installed' },
      {
        ...product,
        kind: 'mcp',
        id: 'c',
        status: 'unauthorized',
        admissionReason: 'enterprise_grant_required'
      },
      { ...product, kind: 'agent', id: 'd', status: 'unauthorized' },
      { ...product, kind: 'mcp', id: 'e', status: 'setup-required' },
      { ...product, id: 'f', status: 'unavailable' },
      { ...product, id: 'g', status: 'listed' }
    ];
    const result = await rankedCatalog(rows, [{ id: 'example.export' }])({});
    const items = result.items as SessionCatalogItem[];
    expect(items.map((item) => item.setup)).toEqual([
      'enable',
      'install',
      'contact-admin',
      'authorize',
      'configure',
      undefined,
      undefined
    ]);
    expect(items.every((item) => !item.use && !item.additionalUses)).toBe(true);
    expect(result.nextAction).toContain('enterprise administrator');
    expect(result.nextAction).toContain('Recheck');
  });

  it('stops catalog retries without inferring installation status or suggesting unavailable tools', async () => {
    const tools = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, searchAssets: async () => undefined }
    });
    const search = tools.find((tool) => tool.id === 'catalog.search')!;
    const input = search.schema.parse({ query: 'Office' });
    const bound = {
      ...run,
      binding: { tools: [{ capability: 'catalog.search' }, { capability: 'tools.load' }] }
    } as unknown as RunRecord;
    const result = await search.run(input, bound, undefined, {
      callId: 'search',
      toolCatalog: [{ id: 'catalog.search' }]
    });
    expect(result).toMatchObject({
      items: [],
      unavailableSources: ['catalog'],
      nextAction: expect.stringContaining('Installation status is unknown')
    });
    expect(result.nextAction).not.toContain('tools.load');
    const fallback = await search.run(input, bound);
    expect(fallback.nextAction).toContain('Do not retry catalog.search');
    expect(fallback.nextAction).toContain('tools.load once');
    expect(fallback).not.toHaveProperty('operations');
    const load = tools.find((tool) => tool.id === 'tools.load')!;
    const empty = await load.run(load.schema.parse({ query: 'Office' }), bound);
    expect(empty).toMatchObject({
      loadedTools: [],
      nextAction: expect.stringContaining('only if available and not already checked')
    });
  });

  it('reports unavailable MCP operations within the current run scope', async () => {
    const mcp = { ...product, kind: 'mcp' as const, name: 'LinkeeMem Enterprise' };
    const search = rankedCatalog([mcp], []);
    const result = await search({ query: 'LinkeeMem' });
    expect(result).toMatchObject({
      items: [{ kind: 'mcp', status: 'ready' }],
      nextAction: expect.stringContaining('Search tools.load by purpose')
    });
    expect((result.items as SessionCatalogItem[])[0]?.use).toBeUndefined();
  });

  it('bounds definitions recommended outside a product too', async () => {
    const search = rankedCatalog(
      [],
      Array.from({ length: 4 }, (_, index) => ({
        id: 'example.read' + index,
        description: 'Read records.',
        inputSchema: { description: 'a'.repeat(5000) }
      }))
    );
    expect(await search({ query: 'records' })).toMatchObject({
      operations: { tool: 'tools.load', names: ['example.read0'] }
    });
  });

  it('keeps approximate products and offers the operations matching the same words', async () => {
    const result = await invoke('similar browser');
    expect(result).toMatchObject({
      match: 'partial',
      items: [{ id: 'ready-plugin' }],
      operations: { tool: 'tools.load', names: ['browser.open'] },
      nextAction: expect.stringContaining('Bound operations also match')
    });
  });

  it('keeps a full product match that needs setup and still offers matching bound operations', async () => {
    const search = rankedCatalog(
      [{ ...product, name: 'Browser Automation', status: 'setup-required' }],
      [{ id: 'browser.open', description: 'Open a browser page for automation.' }]
    );
    const result = await search({ query: 'browser automation' });
    expect(result).toMatchObject({
      items: [{ id: product.id, status: 'setup-required' }],
      operations: { tool: 'tools.load', names: ['browser.open'] },
      nextAction: expect.stringContaining('tools.load')
    });
    expect(result).not.toHaveProperty('items.0.use');
    expect(result).not.toHaveProperty('match');
  });

  it('puts the matching operation in the first batch of a fully matching ready product', async () => {
    const tools = [
      ...Array.from({ length: 8 }, (_, n) => ({
        id: 'example.other' + n,
        description: 'An unrelated operation.'
      })),
      operations[0]!
    ];
    const search = rankedCatalog(
      [
        {
          ...product,
          description: 'Export documents',
          nativeOperations: tools.map(({ id }) => id)
        }
      ],
      tools
    );
    const result = await search({ query: 'export documents' });
    expect(result).toMatchObject({
      items: [
        {
          use: {
            tool: 'tools.load',
            names: [operations[0]!.id]
          },
          additionalUses: [{ tool: 'tools.load', names: tools.slice(0, 8).map((t) => t.id) }]
        }
      ]
    });
    expect(result).not.toHaveProperty('operations');
  });

  it('recommends a declared native operation before a broad product entry point', async () => {
    const search = rankedCatalog(
      [{ ...product, name: 'Office', nativeOperations: ['office.use'] }],
      [
        { id: 'office.use', description: 'Office operations' },
        { id: 'office.listthemes', description: 'Read Office themes.' }
      ],
      { moduleForCapability: builtinCapabilityOwner }
    );
    expect(await search({ query: 'Office listthemes' })).toMatchObject({
      items: [
        {
          use: { tool: 'tools.load', names: ['office.listthemes'] },
          additionalUses: [{ tool: 'tools.load', names: ['office.use'] }]
        }
      ]
    });
  });

  it('fills denied slots with discoverable matches without lowering the relevance threshold', async () => {
    const tools = [
      ...Array.from({ length: 6 }, (_, n) => ({
        id: 'browser.action' + (n + 1),
        description: 'Operate a web form for automation.'
      })),
      { id: 'docs.glossary', description: 'Read a glossary entry about automation.' }
    ];
    const allowed = new Set(['browser.action6', 'docs.glossary']);
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) =>
        new Set(ids.filter((id) => allowed.has(id)))
    );
    const search = rankedCatalog([], tools, { filterDiscoverable });
    await expect(search({ query: 'browser automation' })).resolves.toMatchObject({
      items: [],
      match: 'operations',
      operations: { tool: 'tools.load', names: ['browser.action6'] }
    });
    expect(filterDiscoverable.mock.calls.map(([, names]) => names)).toEqual([
      tools.slice(0, 5).map((tool) => tool.id),
      ['browser.action6']
    ]);
  });

  it('recomputes match and pagination when a live full match replaces host partial matches', async () => {
    const skill = {
      kind: 'skill' as const,
      id: 'export-guide',
      name: 'A guide',
      description: 'Export instructions',
      status: 'ready' as const,
      url: '/market/skills'
    };
    const live = { ...skill, name: 'Workspace Export' };
    const search = rankedCatalog([skill, { ...skill, id: 'another-guide', name: 'Z guide' }], [], {
      liveSessionAssets: async () => [live]
    });
    await expect(search({ query: 'workspace export', limit: 1, kind: 'skill' })).resolves.toEqual({
      items: [{ ...live, url: '/market/skills' }],
      hasMore: false,
      unavailableSources: []
    });
  });

  it('says what to try next when nothing matches, without claiming absence', async () => {
    const result = await invoke('nothing-like-this');
    expect(result).toMatchObject({
      items: [],
      nextAction: expect.stringContaining('not proof')
    });
    expect(result).not.toHaveProperty('match');
    expect(result).not.toHaveProperty('operations');
  });
});
