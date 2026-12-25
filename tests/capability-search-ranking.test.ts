import { describe, expect, it, vi } from 'vitest';
import type { ModelToolSpec, RunRecord } from '@keeco/agent-runtime';
import {
  catalogSearchTool,
  catalogSearchTools,
  createSessionCatalogRanker,
  rankSessionCatalog,
  sessionCatalogContracts,
  sessionCatalogProducts,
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

  it('recognizes a subject in the declared purpose without following tool references or examples', () => {
    const tools = [
      { id: 'archive.read', description: 'Read the archive.' },
      { id: 'storage.list', description: 'List files in an archive.' },
      { id: 'storage.repack', description: 'See archive.list for details.' },
      { id: 'storage.inspect', description: 'List folders. Check the archive.' },
      { id: 'storage.copy', inputSchema: { example: 'list archive files' } }
    ];
    const { loadedTools } = searchToolCatalog(tools, { query: 'list archive files', limit: 10 });
    expect(loadedTools).toContain('storage.list');
    expect(loadedTools).not.toContain('storage.repack');
    expect(loadedTools).not.toContain('storage.inspect');
    expect(loadedTools).not.toContain('storage.copy');
    expect(
      searchToolCatalog([...tools, { id: 'archive.list' }], { query: 'list archive', limit: 10 })
        .loadedTools
    ).not.toContain('storage.list');
    expect(searchToolCatalog(tools, { query: 'archive.read' }).loadedTools).toEqual([
      'archive.read'
    ]);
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

  it('keeps resource searches discoverable without competing with ordinary operations', () => {
    const base = [{ id: 'model.embed', description: 'Embed text using a selected model.' }];
    const tools = [
      ...base,
      ...catalogSearchTools.map((id) => ({ id, description: 'Find a model.' }))
    ];
    for (const query of [
      'embed with a model',
      'search the document index for a description of the model',
      '搜索项目文档里引用的模型'
    ])
      expect(searchToolCatalog(tools, { query })).toEqual(searchToolCatalog(base, { query }));
    expect(searchToolCatalog(tools, { query: '搜索模型' }).loadedTools[0]).toBe('model.search');
    expect(searchToolCatalog(tools, { query: 'find plugins' }).loadedTools[0]).toBe(
      'plugins.search'
    );
    for (const query of [
      '列出工作流、智能体、技能和 MCP 服务',
      'search workflows, agents, skills and MCP services'
    ])
      expect(searchToolCatalog(tools, { query }).loadedTools.slice(0, 4)).toEqual([
        'workflow.search',
        'agent.search',
        'skill.search',
        'mcp.search'
      ]);
    expect(
      searchToolCatalog(tools, { query: 'search', limit: 6 }, { moduleScoped: true }).loadedTools
    ).toEqual(catalogSearchTools);
    for (const name of catalogSearchTools)
      expect(searchToolCatalog(tools, { query: name }).loadedTools).toEqual([name]);
  });

  it('reaches an English operation name from an everyday Chinese action word', () => {
    expect(load('导出')).toEqual(['office.export']);
    expect(load('打开网页')).toEqual(['browser.open']);
  });

  it('keeps writes that mention the requested object out of read searches', () => {
    const tools = [
      { id: 'connector.chat.send-attachment', description: '搜索附件、发送文档或文件。' },
      { id: 'memory.write', description: '查找历史会话记录中的文档。' },
      { id: 'session.messages.read', description: '读取历史会话记录。' },
      { id: 'session.search', description: '按名称查找会话。' }
    ];
    const result = searchToolCatalog(tools, {
      query: '查找历史会话记录中的文档或文件 搜索附件',
      limit: 10
    });
    expect(result.loadedTools).toEqual(['session.search', 'session.messages.read']);
    expect(searchToolCatalog(tools, { query: '发送附件 send attachment' }).loadedTools).toContain(
      tools[0]!.id
    );
    for (const [id, query] of [
      ['agent.finish', 'read assistant message body text'],
      ['session.surface.publish', 'history transcript read conversation text messages'],
      ['slides.create', 'read presentation structure slides text']
    ] as const) {
      const catalog = [{ id, description: query }];
      expect(searchToolCatalog(catalog, { query }, { moduleScoped: true }).loadedTools).toEqual([]);
      expect(searchToolCatalog(catalog, { names: [id] }).loadedTools).toEqual([id]);
    }
  });

  it('does not substitute a title search for a local file lookup', () => {
    const query = '按名称查找本机文件或文件夹';
    const tools = [{ id: 'session.search', description: '按名称查找会话。' }];
    expect(searchToolCatalog(tools, { query }).loadedTools).toEqual([]);
    const paths = { id: 'local.paths.search', description: 'Find local files by name.' };
    expect(searchToolCatalog([...tools, paths], { query }).loadedTools).toEqual([paths.id]);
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

  it('counts definitions by the stated limit without widening the byte budget', () => {
    const tools = Array.from({ length: 6 }, (_, n) => ({
      id: 'records.read' + n,
      description: 'Read records.',
      inputSchema: { description: 'a'.repeat(5000) }
    }));
    expect(searchToolCatalog(tools, { query: 'records' }).loadedTools).toHaveLength(1);
    expect(searchToolCatalog(tools, { query: 'records', limit: 3 }).loadedTools).toHaveLength(1);
    expect(
      searchToolCatalog(tools, { names: tools.map((tool) => tool.id) }).loadedTools
    ).toHaveLength(6);
    tools[0]!.inputSchema.description = 'a'.repeat(20000);
    expect(searchToolCatalog(tools, { query: 'records' }).loadedTools).toEqual([tools[0]!.id]);
    for (const tool of tools) tool.inputSchema.description = '';
    expect(searchToolCatalog(tools, { query: 'records', limit: 2 }).loadedTools).toHaveLength(2);
    expect(searchToolCatalog(tools, { query: 'records', limit: 6 }).loadedTools).toHaveLength(6);
  });

  it('loads the same operation first when unrelated products are installed', () => {
    const unrelated = Array.from({ length: 500 }, (_, n) => ({
      id: `connector.ledger${n}.sync`,
      description: `Synchronize ledger ${n} with the accounting service.`
    }));
    for (const query of ['导出文档 export', 'inspect a document', 'open a web page'])
      expect(searchToolCatalog([...unrelated, ...operations], { query }).loadedTools[0]).toBe(
        searchToolCatalog(operations, { query }).loadedTools[0]
      );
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
  it('rechecks earlier matches without spending new slots or suggesting a reload', async () => {
    const held = 'records.read';
    const fresh = 'records.inspect';
    const catalog = [{ id: held, inputSchema: { required: ['id', 'revision'] } }, { id: fresh }];
    const allowed = new Set([held, fresh]);
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [], listNativeDiscoveredTools: async () => [held] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable: async (_run, ids) => new Set(ids.filter((id) => allowed.has(id)))
      }
    }).find((tool) => tool.id === 'tools.load')!;
    const run = {
      id: 'run',
      executionKind: 'harness',
      binding: { tools: catalog.map(({ id }) => ({ capability: id })) }
    } as unknown as RunRecord;
    const invoke = (input: Record<string, unknown>) =>
      tool.run(tool.schema.parse(input), run, undefined, { callId: 'find', toolCatalog: catalog });
    const query = { query: 'records', limit: 1 };
    expect(await invoke(query)).toMatchObject({ loadedTools: [fresh], alreadyLoaded: [held] });
    allowed.delete(fresh);
    for (const input of [query, { names: [held] }, { query: held }]) {
      expect(await invoke(input)).toMatchObject({
        loadedTools: [held],
        alreadyLoaded: [held],
        nextTool: held,
        required: ['id', 'revision'],
        nextAction: expect.stringContaining('Do not reload')
      });
    }
    allowed.delete(held);
    const unavailable = await invoke(query);
    expect(unavailable).toMatchObject({
      loadedTools: [],
      nextAction: expect.stringContaining('Do not repeat')
    });
    expect(JSON.stringify(unavailable)).not.toContain(held);
    allowed.add(fresh);
    expect(await invoke(query)).not.toHaveProperty('alreadyLoaded');
  });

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

  it('lists authorized matches that did not fit by name and purpose', async () => {
    const catalog = ['a', 'b', 'hidden'].map((name) => ({
      id: 'records.' + name,
      description: `Read records ${name}.`,
      inputSchema: { description: 'x'.repeat(8000) }
    }));
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable: async (_run, ids) => new Set(ids.filter((id) => !id.includes('hidden')))
      }
    }).find((t) => t.id === 'tools.load')!;
    const run = {
      binding: { tools: catalog.map((t) => ({ capability: t.id })) }
    } as unknown as RunRecord;
    expect(
      await tool.run(tool.schema.parse({ query: 'read records', limit: 20 }), run, undefined, {
        callId: 'search',
        toolCatalog: catalog
      })
    ).toMatchObject({
      loadedTools: ['records.a'],
      hasMore: true,
      more: [{ name: 'records.b', purpose: 'Read records b.' }],
      nextAction: expect.stringContaining('exact name')
    });
  });

  it('loads the known names of a request and suggests only related ones for the rest', async () => {
    const catalog = ['records.view', 'records.export', 'tools.script'].map((id) => ({
      id,
      description: 'Read records.'
    }));
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable: async (_run, ids) => new Set(ids)
      }
    }).find((t) => t.id === 'tools.load')!;
    const run = {
      binding: { tools: catalog.map((t) => ({ capability: t.id })) }
    } as unknown as RunRecord;
    const load = (names: string[]) =>
      tool.run(tool.schema.parse({ names }), run, undefined, {
        callId: 'search',
        toolCatalog: catalog
      });
    const partial = await load(['records.view', 'record.read']);
    expect(partial).toMatchObject({
      loadedTools: ['records.view'],
      nextAction: expect.stringContaining('records.export')
    });
    expect(partial).toMatchObject({ nextAction: expect.not.stringContaining('tools.script') });
    await expect(load(['todos.read'])).rejects.toThrow('Do not retry these names');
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
      'Closest available names: linkeemem_memory_save_a, linkeemem_memory_save_b.'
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

describe('resource search by kind', () => {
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
  }).find((tool) => tool.id === catalogSearchTool('plugin'))!;
  const run = {
    id: 'run-1',
    input: {
      principal: { subject: { kind: 'user', id: 'user-1' }, accountAuthentication: 'user-1' }
    },
    binding: { tools: [{ capability: 'example.export' }, { capability: 'browser.open' }] }
  } as unknown as RunRecord;
  const invoke = (query: string) => search.run(search.schema.parse({ query }), run);

  it.each(catalogSearchTools)(
    '%s offers only the verified review page when helping an administrator',
    async (name) => {
      const reviewUrl = '/console/resource-grants?tid=tenant&requests=pending';
      const lookup = vi
        .fn()
        .mockResolvedValue({ reviewUrl, items: [], hasMore: false, unavailableSources: [] });
      const live = vi.fn();
      const tool = agentRuntimeTools({
        store: { listCalls: async () => [] },
        catalog: { describeCapability: () => null, searchAssets: lookup, liveSessionAssets: live }
      }).find((entry) => entry.id === name)!;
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
    }
  );

  it.each(['agent', 'skill', 'mcp', 'workflow', 'model', 'plugin'] as const)(
    'loads the %s search on demand and keeps its query and results within that kind',
    async (kind) => {
      const name = catalogSearchTool(kind);
      const row = {
        id: 'example',
        name: 'Example',
        description: '',
        url: '/',
        status: 'ready'
      } as const;
      const searchAssets = vi.fn(async (_run: RunRecord, _query: SessionCatalogQuery) => ({
        items: [
          { ...row, kind },
          { ...row, kind: kind === 'skill' ? ('agent' as const) : ('skill' as const) }
        ],
        hasMore: false,
        unavailableSources: []
      }));
      const liveSessionAssets = vi.fn(async () => []);
      const filterDiscoverable = vi.fn(
        async (_run: RunRecord, ids: readonly string[]) => new Set(ids)
      );
      const tools = agentRuntimeTools({
        store: { listCalls: async () => [] },
        catalog: {
          describeCapability: () => null,
          searchAssets,
          liveSessionAssets,
          filterDiscoverable
        }
      });
      const bound = {
        ...run,
        binding: { tools: [{ capability: name }, { capability: 'browser.open' }] }
      } as unknown as RunRecord;
      const load = tools.find((tool) => tool.id === 'tools.load')!;
      await expect(load.run({ names: [name] }, bound)).resolves.toMatchObject({
        loadedTools: [name]
      });
      filterDiscoverable.mockClear();
      const tool = tools.find((tool) => tool.id === name)!;
      expect(tool.schema.safeParse({ kind: 'agent' }).success).toBe(false);
      expect(tool.schema.safeParse({ kinds: ['model'] }).success).toBe(false);
      const result = await tool.run({ query: 'browser' }, bound);
      expect(searchAssets).toHaveBeenCalledExactlyOnceWith(bound, {
        kind,
        query: 'browser',
        source: 'host',
        limit: 8
      });
      expect(liveSessionAssets).toHaveBeenCalledTimes(['agent', 'skill'].includes(kind) ? 1 : 0);
      expect(filterDiscoverable).not.toHaveBeenCalled();
      expect(result.items).toEqual([{ ...row, kind }]);
      expect(result).not.toHaveProperty('operations');
    }
  );

  const rankedCatalog = (
    rows: SessionCatalogItem[],
    tools: ModelToolSpec[],
    options: {
      moduleForCapability?: (id: string) => string | undefined;
      filterDiscoverable?: (run: RunRecord, ids: readonly string[]) => Promise<ReadonlySet<string>>;
      liveSessionAssets?: () => Promise<readonly (SessionCatalogItem & { kind: 'skill' })[]>;
    } = {}
  ) => {
    const searches = agentRuntimeTools({
      ...(options.moduleForCapability ? { moduleForCapability: options.moduleForCapability } : {}),
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        async searchAssets(_run, query) {
          const scoped = rows.filter((row) => row.kind === query.kind);
          const projected = await query[sessionCatalogContracts]?.(scoped);
          const ranked = rankSessionCatalog(
            scoped.map((row) => ({ ...row, contracts: projected?.get(row) ?? [] })),
            query.query
          );
          return {
            items: ranked.rows
              .slice(0, query.limit)
              .map(({ contracts: _contracts, ...item }) => item),
            hasMore: ranked.rows.length > query.limit,
            unavailableSources: [],
            ...(ranked.match === 'partial' && ranked.rows.length ? { match: 'partial' } : {})
          };
        },
        ...options
      }
    });
    const bound = {
      ...run,
      binding: {
        tools: tools.map(({ id, operation }) => ({
          capability: id,
          operations: operation ? [operation] : []
        }))
      }
    } as unknown as RunRecord;
    return ({ kind = rows[0]?.kind ?? 'plugin', ...input }: Partial<SessionCatalogQuery>) => {
      const tool = searches.find((tool) => tool.id === catalogSearchTool(kind))!;
      return tool.run(tool.schema.parse(input), bound, undefined, {
        callId: 'search',
        toolCatalog: tools
      });
    };
  };

  it('leads a purpose no product text matches to the product that owns the fitting operation', async () => {
    await expect(invoke('export')).resolves.toMatchObject({
      match: 'operations',
      items: [{ id: 'ready-plugin', use: { tool: 'tools.load', names: ['example.export'] } }],
      nextAction: expect.stringContaining('tools.load')
    });
  });

  it('does not infer a product or suggest an operation from a parameter or a shared verb alone', async () => {
    const tools = [
      {
        id: 'records.export',
        description: '导出记录。Export audit records.',
        inputSchema: { properties: { ticker: { type: 'string' } } }
      }
    ];
    const search = rankedCatalog([{ ...product, nativeOperations: ['records.export'] }], tools);
    for (const query of ['ticker', '导出星图', 'export 星图']) {
      expect(searchToolCatalog(tools, { query }).loadedTools).toEqual(['records.export']);
    }
    for (const query of ['ticker', '导出星图', 'export 星图', 'export constellations']) {
      const result = await search({ query });
      expect(result.items).toEqual([]);
      expect(result).not.toHaveProperty('operations');
      expect(result).not.toHaveProperty('match');
    }
    for (const query of ['records.export', 'export', '导出记录', 'audit', 'export audit']) {
      expect(await search({ query })).toMatchObject({
        match: 'operations',
        items: [{ id: product.id, use: { names: ['records.export'] } }]
      });
    }
  });

  it('pages product owners in permitted operation order and counts each owner once', async () => {
    const search = rankedCatalog(
      [
        { ...product, id: 'alpha', nativeOperations: ['alpha.export'] },
        { ...product, id: 'hidden', nativeOperations: ['hidden.export'] },
        { ...product, id: 'zulu', nativeOperations: ['zulu.export', 'other.export'] }
      ],
      ['hidden.export', 'zulu.export', 'other.export', 'alpha.export'].map((id) => ({ id })),
      {
        filterDiscoverable: async (_run, ids) => new Set(ids.filter((id) => id !== 'hidden.export'))
      }
    );
    const query = { query: 'export' };
    expect(await search({ ...query, limit: 1 })).toMatchObject({
      match: 'operations',
      items: [{ id: 'zulu', use: { names: ['zulu.export', 'other.export'] } }],
      hasMore: true
    });
    expect(await search(query)).toMatchObject({
      items: [{ id: 'zulu' }, { id: 'alpha' }],
      hasMore: false
    });
  });

  it('reuses the host product snapshot beyond the first page without publishing it', async () => {
    const others = Array.from({ length: 50 }, (_, i) => ({
      ...product,
      id: 'unrelated-' + i,
      nativeOperations: []
    }));
    const searchAssets = vi.fn(async () => ({
      items: [],
      hasMore: false,
      unavailableSources: [],
      [sessionCatalogProducts]: [...others, product]
    }));
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, searchAssets }
    }).find((tool) => tool.id === 'plugins.search')!;
    const result = await tool.run({ query: 'export' }, run);
    expect(searchAssets).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      items: [{ id: product.id, use: { tool: 'tools.load', names: ['example.export'] } }]
    });
    expect(Object.getOwnPropertySymbols(result)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('providerKey');
  });

  it('keeps operation-only fallback scoped to authorized owners in the selected kind', async () => {
    const services = [
      product,
      { ...product, kind: 'mcp' as const, id: 'other', nativeOperations: ['browser.export'] }
    ];
    const liveSessionAssets = vi.fn(async () => []);
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) => new Set(ids)
    );
    const search = rankedCatalog(services, [{ id: 'example.export' }, { id: 'browser.export' }], {
      liveSessionAssets,
      filterDiscoverable
    });
    const result = await search({ kind: 'plugin', query: 'export' });
    expect(result).toMatchObject({
      match: 'operations',
      items: [{ id: 'ready-plugin', use: { tool: 'tools.load', names: ['example.export'] } }]
    });
    expect(result).not.toHaveProperty('operations');
    expect(filterDiscoverable.mock.calls.flatMap(([, ids]) => ids)).not.toContain('browser.export');
    expect(liveSessionAssets).not.toHaveBeenCalled();
  });

  it('separates Bundle and MCP operations even when both share an installation', async () => {
    const installationId = product.id;
    const items = [product, { ...product, kind: 'mcp' as const, nativeOperations: [] }];
    const tools = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        searchAssets: async (_run, query) => ({
          items: query.query ? [] : items,
          [sessionCatalogProducts]: items,
          hasMore: false,
          unavailableSources: []
        })
      }
    });
    const bound = {
      ...run,
      binding: {
        tools: [
          {
            capability: 'plugin.native',
            operations: ['export'],
            sessionPlugin: { installationId },
            plugin: { installationId }
          },
          {
            capability: 'plugin.remote',
            operations: ['export'],
            sessionPlugin: { installationId },
            plugin: { installationId, provider: { protocol: 'mcp' } }
          },
          {
            capability: 'plugin.sibling',
            operations: ['export'],
            sessionPlugin: { installationId },
            plugin: { installationId: 'sibling', provider: { protocol: 'mcp' } }
          }
        ]
      }
    } as unknown as RunRecord;
    const invoke = (name: string, query?: string) =>
      tools
        .find((tool) => tool.id === name)!
        .run({ query }, bound, undefined, {
          callId: 'search',
          toolCatalog: ['native', 'remote', 'sibling'].map((key) => ({
            id: key + '.export',
            capabilityId: 'plugin.' + key,
            operation: 'export'
          }))
        });
    const bundle = { kind: 'plugin', use: { tool: 'tools.load', names: ['native.export'] } };
    const mcp = { kind: 'mcp', use: { tool: 'tools.load', names: ['remote.export'] } };
    for (const query of [undefined, 'export']) {
      expect(await invoke('plugins.search', query)).toMatchObject({ items: [bundle] });
      expect(await invoke('mcp.search', query)).toMatchObject({ items: [mcp] });
    }
  });

  it('projects only authorized operation names and input keys, scoped to this lookup and provider', async () => {
    const mcp = { ...product, kind: 'mcp' as const };
    const permission = new Set(['remote.convert']);
    const filterDiscoverable = vi.fn(
      async (_run: RunRecord, ids: readonly string[]) =>
        new Set(ids.filter((id) => permission.has(id)))
    );
    const projected: unknown[] = [];
    const search = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable,
        async searchAssets(_run, query) {
          const values = await query[sessionCatalogContracts]!([product, mcp]);
          projected.push([...values.entries()]);
          return {
            items: [],
            [sessionCatalogProducts]: [product, mcp],
            hasMore: false,
            unavailableSources: []
          };
        }
      }
    }).find(({ id }) => id === catalogSearchTool('mcp'))!;
    const bound = {
      ...run,
      binding: {
        tools: [
          {
            capability: 'plugin.client',
            operations: ['convert', 'convert_private'],
            plugin: { installationId: product.id, provider: { protocol: 'mcp' } }
          },
          { capability: 'other.ping' }
        ]
      }
    } as unknown as RunRecord;
    const toolCatalog: ModelToolSpec[] = [
      { id: 'other.ping' },
      {
        id: 'remote.convert',
        capabilityId: 'plugin.client',
        operation: 'convert',
        description: 'Convert CSV to JSON',
        inputSchema: {
          properties: {
            csvFile: { default: 'private example', properties: { nested: {} } },
            targetFormat: { enum: ['application/json', 'xml'] },
            imageId: { type: 'string' },
            audioTrack: { type: 'number' },
            output_format: { enum: ['pdf', 'auto'] }
          }
        }
      },
      ...['convert_private', 'convert_unbound'].map((operation) => ({
        id: 'remote.' + operation,
        operation,
        capabilityId: 'plugin.client',
        get inputSchema(): Record<string, unknown> {
          throw new Error('unavailable schema');
        },
        get description(): string {
          throw new Error('unavailable description');
        }
      }))
    ];
    const lookup = () =>
      search.run({ query: 'convert CSV to JSON' }, bound, undefined, {
        callId: 'inspect',
        toolCatalog
      });
    const result = await lookup();
    expect(projected).toEqual([
      [
        [
          mcp,
          [
            {
              volatile: true,
              operation: 'convert',
              inputs: ['csvFile'],
              outputs: ['json', 'xml'],
              parameters: ['imageId', 'audioTrack']
            }
          ]
        ]
      ]
    ]);
    expect(result).toMatchObject({
      items: [{ kind: 'mcp', use: { names: ['remote.convert'] } }]
    });
    expect(JSON.stringify(result)).not.toMatch(/private|csvFile|convert_unbound/);
    expect(filterDiscoverable.mock.calls.map(([, ids]) => ids)).toEqual([
      ['remote.convert', 'remote.convert_private']
    ]);
    permission.clear();
    expect(await lookup()).toMatchObject({ items: [] });
    expect(projected.at(-1)).toEqual([]);
    expect(filterDiscoverable).toHaveBeenCalledTimes(2);
  });

  it('keeps a shared entry point local to the matching product when projecting contracts', async () => {
    const invoice = { ...product, name: 'Invoice', nativeOperations: ['vendor.apply'] };
    const inventory = { ...invoice, id: 'inventory', name: 'Inventory' };
    const search = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        async searchAssets(_run, query) {
          const values = await query[sessionCatalogContracts]!([invoice, inventory]);
          expect([...values.keys()]).toEqual([invoice]);
          return { items: [invoice], hasMore: false, unavailableSources: [] };
        }
      }
    }).find(({ id }) => id === 'plugins.search')!;
    const bound = {
      ...run,
      binding: { tools: [{ capability: 'vendor.apply' }] }
    } as unknown as RunRecord;
    await search.run({ query: 'delete invoice' }, bound);
  });

  it('resolves MCP aliases by their own words and respects per-operation output choices', async () => {
    const mcp = { ...product, kind: 'mcp' as const };
    const allowed = vi.fn(async (_run: RunRecord, ids: readonly string[]) => new Set(ids));
    const search = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable: allowed,
        searchAssets: async () => ({
          items: [],
          hasMore: false,
          unavailableSources: [],
          [sessionCatalogProducts]: [mcp]
        })
      }
    }).find(({ id }) => id === 'mcp.search')!;
    const bound = {
      ...run,
      binding: {
        tools: [
          {
            capability: 'plugin.remote',
            operations: ['exportInvoice', 'exportReceipt'],
            plugin: { installationId: product.id, provider: { protocol: 'mcp' } },
            display: { operation: { en: 'Sales dispatcher' } }
          }
        ]
      }
    } as unknown as RunRecord;
    const lookup = (query: string) =>
      search.run({ query }, bound, undefined, {
        callId: 'lookup',
        toolCatalog: [
          {
            id: 'opaque.a',
            capabilityId: 'plugin.remote',
            operation: 'exportInvoice',
            inputSchema: { properties: { outputFormat: { const: 'pdf' } } }
          },
          {
            id: 'opaque.b',
            capabilityId: 'plugin.remote',
            operation: 'exportReceipt',
            inputSchema: { properties: { outputFormat: { const: 'csv' } } }
          }
        ]
      });
    expect(await lookup('invoice')).toMatchObject({
      items: [{ kind: 'mcp', use: { names: ['opaque.a'] } }]
    });
    expect(allowed.mock.calls[0]?.[1]).toEqual(['opaque.a']);
    expect(await lookup('export invoice to CSV')).toMatchObject({ items: [] });
    expect(await lookup('export receipt to CSV')).toMatchObject({
      items: [{ kind: 'mcp', use: { names: ['opaque.b'] } }]
    });
  });

  it('can find an opaque operation by its bound display name before inspecting its authorized help', async () => {
    const id = 'vendor.invoke';
    let allowed = false;
    const search = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        filterDiscoverable: async (_run, ids) => {
          expect(ids).toEqual([id]);
          allowed = true;
          return new Set(ids);
        },
        searchAssets: async () => ({
          items: [],
          hasMore: false,
          unavailableSources: [],
          [sessionCatalogProducts]: [{ ...product, nativeOperations: [id] }]
        })
      }
    }).find(({ id }) => id === catalogSearchTool('plugin'))!;
    const bound = {
      ...run,
      binding: { tools: [{ capability: id, display: { operation: { en: 'Audit trail' } } }] }
    } as unknown as RunRecord;
    const result = await search.run({ query: 'audit' }, bound, undefined, {
      callId: 'lookup',
      toolCatalog: [
        {
          id,
          get description() {
            expect(allowed).toBe(true);
            return 'Audit trail';
          }
        }
      ]
    });
    expect(result).toMatchObject({
      match: 'operations',
      items: [{ id: product.id, use: { names: [id] } }]
    });
  });

  it('keeps conflicting actions out of both product suggestions and operation fallback', async () => {
    const tools = [
      { id: 'invoice.delete', description: 'Export or remove invoice records.' },
      { id: 'invoice.export', description: 'Export invoice records.' }
    ];
    const row = { ...product, nativeOperations: tools.map(({ id }) => id) };
    for (const description of ['', 'export invoice records']) {
      const query = { query: 'export invoice records' };
      const result = await rankedCatalog([{ ...row, description }], tools)(query);
      expect(result).toMatchObject({ items: [{ use: { names: ['invoice.export'] } }] });
      expect(JSON.stringify(result)).not.toContain('invoice.delete');
      const conflict = await rankedCatalog([{ ...row, description }], tools.slice(0, 1))(query);
      expect(conflict).not.toHaveProperty('operations');
      expect(conflict).not.toHaveProperty('items.0.use');
      expect(conflict).not.toHaveProperty('items.0.read');
    }
  });

  it('checks input format on each operation and preserves an explicitly named callable', async () => {
    const tools = [
      { id: 'file.convert', inputSchema: { properties: { jsonFile: {} } } },
      { id: 'file.read', inputSchema: { properties: { csvFile: {} } } }
    ].map((tool) => ({ ...tool, description: 'Convert CSV to JSON files.' }));
    const search = rankedCatalog([{ ...product, nativeOperations: tools.map((t) => t.id) }], tools);
    const conflict = await search({ query: 'convert CSV to JSON' });
    expect(conflict).toMatchObject({ items: [] });
    expect(conflict).not.toHaveProperty('operations');
    const exact = rankedCatalog(
      [{ ...product, nativeOperations: ['opaque.delete'] }],
      [{ id: 'opaque.delete', operation: 'read' }]
    );
    expect(await exact({ query: 'opaque.delete' })).toMatchObject({
      items: [{ id: product.id, use: { names: ['opaque.delete'] } }]
    });
  });

  it('does not bring back a conflicting owner through an untyped sibling', async () => {
    const tools = [
      { id: 'invoice.convert', inputSchema: { properties: { jsonFile: {} } } },
      { id: 'invoice.format', inputSchema: { properties: { csvFile: {} } } }
    ].map((t) => ({ ...t, description: 'Convert invoice CSV to JSON.' }));
    const search = rankedCatalog(
      [{ ...product, name: 'Invoice', nativeOperations: tools.map((t) => t.id) }],
      tools
    );
    const result = await search({ query: 'convert invoice CSV to JSON' });
    expect(result).toMatchObject({ items: [] });
    expect(result).not.toHaveProperty('operations');
  });

  it.each([
    ['none', 'delete invoice', true],
    ['idempotent', 'read-only invoice', false]
  ] as const)(
    'does not preload an incompatible %s operation or a follow-up for it',
    async (sideEffect, queryText, readOnly) => {
      const id = 'invoice.apply';
      const row = { ...product, nativeOperations: [id] };
      const describeCapability = vi.fn(() => ({
        id,
        version: '1',
        sideEffect,
        run: async () => ({})
      }));
      const search = agentRuntimeTools({
        store: { listCalls: async () => [] },
        catalog: {
          describeCapability,
          filterDiscoverable: async (_run, ids) => new Set(ids),
          async searchAssets(_run, query) {
            const values = await query[sessionCatalogContracts]!([row]);
            expect(values.get(row)).toEqual([{ operation: id, readOnly, volatile: true }]);
            return { items: [row], hasMore: false, unavailableSources: [] };
          }
        }
      }).find(({ id }) => id === 'plugins.search')!;
      const bound = {
        ...run,
        binding: {
          tools: [{ capability: id, capabilityVersion: '1' }, { capability: 'plugins.read' }]
        }
      } as unknown as RunRecord;
      const result = await search.run({ query: queryText }, bound);
      expect(result).toMatchObject({ items: [{ id: product.id }] });
      expect(result).not.toHaveProperty('items.0.use');
      expect(result).not.toHaveProperty('items.0.read');
      expect(describeCapability).toHaveBeenCalledTimes(1);
    }
  );

  it('searches models without consulting live resources or operations', async () => {
    const liveSessionAssets = vi.fn(async () => []);
    const filterDiscoverable = vi.fn(async () => new Set<string>());
    const row = {
      kind: 'model',
      id: 'v1',
      name: 'Browser',
      description: '',
      status: 'ready',
      url: '/'
    } as const;
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        searchAssets: async () => ({
          items: [row],
          hasMore: false,
          unavailableSources: []
        }),
        liveSessionAssets,
        filterDiscoverable
      }
    }).find(({ id }) => id === catalogSearchTool('model'))!;
    expect(await tool.run({ query: 'browser' }, run)).toEqual({
      items: [row],
      hasMore: false,
      unavailableSources: []
    });
    expect(liveSessionAssets).not.toHaveBeenCalled();
    expect(filterDiscoverable).not.toHaveBeenCalled();
  });

  it('does not suggest a bound operation when no product owns it', async () => {
    const result = await invoke('browser');
    expect(result.items).toEqual([]);
    expect(result).not.toHaveProperty('match');
    expect(result).not.toHaveProperty('operations');
    expect(JSON.stringify(result)).not.toContain('browser.open');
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
    const search = rankedCatalog(rows, [{ id: 'example.export' }]);
    const results = await Promise.all(
      [...new Set(rows.map((row) => row.kind))].map((kind) => search({ kind }))
    );
    const items = (results.flatMap((result) => result.items) as SessionCatalogItem[]).sort((a, b) =>
      a.id.localeCompare(b.id)
    );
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
    const guidance = results.map((result) => result.nextAction).join(' ');
    expect(guidance).toContain('enterprise administrator');
    expect(guidance).toContain('[name](url)');
    expect(guidance).toContain('Recheck');
  });

  it('stops catalog retries without inferring installation status or suggesting unavailable tools', async () => {
    const tools = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null, searchAssets: async () => undefined }
    });
    const name = catalogSearchTool('plugin');
    const search = tools.find((tool) => tool.id === name)!;
    const input = search.schema.parse({ query: 'Office' });
    const bound = {
      ...run,
      binding: { tools: [{ capability: name }, { capability: 'tools.load' }] }
    } as unknown as RunRecord;
    const result = await search.run(input, bound, undefined, {
      callId: 'search',
      toolCatalog: [{ id: name }]
    });
    expect(result).toMatchObject({
      items: [],
      unavailableSources: ['catalog'],
      nextAction: expect.stringContaining('Installation status is unknown')
    });
    expect(result.nextAction).not.toContain('tools.load');
    const fallback = await search.run(input, bound);
    expect(fallback.nextAction).toContain(`Do not retry ${name}`);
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

  it('keeps partial matches without suggesting operations owned by other products', async () => {
    const result = await invoke('similar browser');
    expect(result).toMatchObject({
      match: 'partial',
      items: [{ id: 'ready-plugin' }],
      nextAction: expect.stringContaining('partial matches')
    });
    expect(result).not.toHaveProperty('operations');
    expect(JSON.stringify(result)).not.toContain('browser.open');
  });

  it('keeps a full match that needs setup without offering its bound operations', async () => {
    const search = rankedCatalog(
      [
        {
          ...product,
          name: 'Browser Automation',
          status: 'setup-required',
          nativeOperations: ['browser.open']
        }
      ],
      [{ id: 'browser.open', description: 'Open a browser page for automation.' }]
    );
    const result = await search({ query: 'browser automation' });
    expect(result).toMatchObject({
      items: [{ id: product.id, status: 'setup-required', setup: 'configure' }],
      nextAction: expect.stringContaining('Recheck')
    });
    expect(result).not.toHaveProperty('operations');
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
    const owners = tools.map(({ id }, i) => ({
      ...product,
      id: 'owner-' + (i + 1),
      nativeOperations: [id]
    }));
    const search = rankedCatalog(owners, tools, { filterDiscoverable });
    await expect(search({ query: 'browser automation' })).resolves.toMatchObject({
      match: 'operations',
      items: [{ id: 'owner-6', use: { tool: 'tools.load', names: ['browser.action6'] } }]
    });
    expect(filterDiscoverable.mock.calls.map(([, names]) => names)).toEqual([
      tools.slice(0, 5).map((tool) => tool.id),
      ['browser.action6']
    ]);
    filterDiscoverable.mockClear();
    tools.slice(0, 5).forEach((tool) => allowed.add(tool.id));
    await search({ query: 'browser automation' });
    expect(filterDiscoverable).toHaveBeenCalledTimes(1);
  });

  it('ranks live skills with host keywords before paging and keeps host authority on duplicate IDs', async () => {
    const rank = createSessionCatalogRanker();
    const agents = vi.fn(() => null);
    const host = createSessionCatalog(
      {
        allowed: async () => true,
        plugins: async () => [],
        agents,
        community: async () => null,
        models: async () => [],
        skills: async () => ({
          data: [
            {
              name: 'A helper',
              skillId: 'helper',
              state: 'installed',
              invocationName: 'invoice',
              source: { kind: 'imported', remoteAssetId: 'helper' },
              versions: [{ label: 'v1', selections: [{ skillId: 'helper', revisionId: 'v1' }] }]
            }
          ],
          unavailable: [],
          unavailableItems: [
            {
              kind: 'skill',
              id: 'blocked',
              name: 'Blocked',
              description: '',
              status: 'unauthorized',
              url: '/'
            }
          ]
        })
      },
      rank
    );
    const file = { path: '.agents/skills/invoice/SKILL.md', expectedVersion: 4 };
    const workspace = {
      kind: 'skill' as const,
      id: 'workspace/p/d/invoice',
      name: 'invoice',
      description: 'paperwork',
      file
    };
    const liveSessionAssets = vi.fn(async (_run: RunRecord, kind?: 'agent' | 'skill') =>
      kind === 'agent'
        ? []
        : [{ kind: 'skill' as const, id: 'blocked', name: 'invoice', description: '' }, workspace]
    );
    const tool = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        liveSessionAssets,
        searchAssets: (_run, query) => host({ tenantId: 't', userId: 'u' }, query),
        filterDiscoverable: async (_run, ids) => new Set(ids)
      }
    }).find((t) => t.id === catalogSearchTool('skill'))!;
    const bound = {
      ...run,
      input: { ...run.input, sessionContext: { sessionId: 'session' } },
      binding: { tools: [{ capability: 'workspace.files.read' }] }
    } as unknown as RunRecord;
    const result = await tool.run({ query: 'invoice', limit: 1 }, bound);
    expect(result).toMatchObject({
      items: [{ id: workspace.id, use: { tool: 'workspace.files.read', arguments: file } }],
      hasMore: true
    });
    expect(liveSessionAssets).toHaveBeenCalledExactlyOnceWith(bound, 'skill');
    expect(agents).not.toHaveBeenCalled();
    expect(rank.stats().entries).toBe(0);
    expect(await tool.run({}, bound)).toMatchObject({
      items: [
        { id: 'helper', revision: 'v1' },
        { id: workspace.id },
        { id: 'blocked', name: 'Blocked', status: 'unauthorized', setup: 'authorize' }
      ]
    });
    liveSessionAssets.mockClear();
    expect(await tool.run({ query: 'paperwork' }, bound)).toMatchObject({
      items: [{ id: workspace.id }],
      hasMore: false
    });
    expect(liveSessionAssets).toHaveBeenCalledExactlyOnceWith(bound, 'skill');
    liveSessionAssets.mockResolvedValueOnce([]);
    expect(await tool.run({ query: 'invoice' }, bound)).toMatchObject({
      items: [{ id: 'helper', revision: 'v1' }],
      hasMore: false
    });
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
    await expect(search({ query: 'workspace export', limit: 1 })).resolves.toEqual({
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
