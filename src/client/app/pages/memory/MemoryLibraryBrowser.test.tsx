import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryLibraryBrowser } from '@keeco/plugins/memory/client/MemoryLibraryBrowser';
import type { LibraryAccess } from '@keeco/plugins/memory/public';
import { ApiError } from '@keeco/shared/api/errors';
import { apiCommand, apiResponse } from '@keeco/shared/api/client';

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiCommand: vi.fn(),
  apiResponse: vi.fn()
}));

beforeEach(() => {
  vi.mocked(apiResponse)
    .mockReset()
    .mockImplementation(async (path, options) =>
      Response.json(await apiCommand(path, options?.body, { signal: options?.signal }))
    );
});

const fullAccess: LibraryAccess = {
  sections: ['graph', 'memories', 'passages', 'experiences', 'skills'],
  createExperience: true,
  saveSkill: true
};

it('keeps documents browsable and the selected ordering when index counts cannot be read', async () => {
  const docs = [
    { path: 'notes/a.md', source: 'notes/a.md', size: 10 },
    { path: 'notes/b.md', source: 'notes/b.md', size: 20 }
  ];
  vi.mocked(apiCommand).mockImplementation(async (_path, request) => {
    const { view } = request as { view: string };
    if (view === 'documents') return { view, items: docs };
    if (view === 'documentIndex') throw new Error('offline');
    if (view === 'document') return { view, text: 'Document body', next: null };
    throw new Error('unexpected request');
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="docs"
        identity="owner"
        access={{
          ...fullAccess,
          sections: ['passages'],
          readDocuments: true,
          documentIndex: true
        }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('无法读取索引分块数');
  expect(screen.getByText('30 B')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '排序' }));
  fireEvent.click(await screen.findByText('按大小排序'));
  const firstFile = () =>
    within(screen.getByRole('region', { name: '笔记' })).getAllByRole('button')[0]!;
  expect(firstFile().getAttribute('aria-label')).toBe('b.md');
  fireEvent.click(firstFile());
  await screen.findByText('Document body');
  fireEvent.click(screen.getByRole('button', { name: '返回文档目录' }));
  await screen.findByRole('button', { name: 'b.md' });
  expect(firstFile()).toBe(document.activeElement);
});

it('reads experiences by source and preserves the filter after reading a record', async () => {
  const record = {
    id: 'record',
    title: '巡灯',
    context: '日落前',
    procedure: '检查灯芯',
    sourceMemoryId: 'old-memory-12'
  };
  vi.mocked(apiCommand).mockImplementation(async (_path, request) => {
    const { action, origin, view } = request as { action?: string; origin?: string; view?: string };
    if (view === 'evolutionStatus')
      return { view, enabled: true, configured: true, pendingSessions: 5, pendingMaterials: 2 };
    if (action === 'detail') return record;
    if (action === 'list')
      return {
        items:
          origin === 'memory'
            ? [
                {
                  id: record.id,
                  title: record.title,
                  excerpt: record.context,
                  origin: 'memory'
                }
              ]
            : [],
        next: null
      };
    throw new Error('unexpected request');
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="experiences"
        identity="owner"
        access={{
          ...fullAccess,
          sections: ['experiences'],
          evolutionStatus: true
        }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('暂无经验记录');
  const metrics = within(await screen.findByRole('region', { name: '经验沉淀' }));
  expect(metrics.getByText('5')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '经验来源' }));
  fireEvent.click(await screen.findByText('由记忆整理'));
  fireEvent.click(await screen.findByRole('button', { name: '巡灯' }));
  await screen.findByText('old-memory-12');
  fireEvent.click(screen.getByRole('button', { name: '返回经验列表' }));
  const item = await screen.findByRole('button', { name: '巡灯' });
  expect(document.activeElement).toBe(item);
  expect(item.textContent).toContain('日落前');
});

it.each([false, true])(
  'opens scoped excerpts when the original is unavailable (reader=%s), and retries a scoped search',
  async (reader) => {
    const source = String.raw`notes\灯塔.md`;
    vi.mocked(apiCommand)
      .mockClear()
      .mockImplementation(async (_path, request) => {
        const input = request as { view: string; query?: string };
        if (input.view === 'graph')
          return { view: 'graph', nodes: 0, edges: 0, node_types: {}, relations: {} };
        if (input.view === 'documents')
          return {
            view: 'documents',
            items: [{ path: 'notes/灯塔.md', source, size: 360 }]
          };
        if (input.view === 'passages' && input.query === '灯塔')
          return {
            view: 'passages',
            results: [
              { id: 'preview', text: '## 值守记录\n\n灯塔每天开放。', source: 'notes/灯塔.md' }
            ]
          };
        throw new ApiError(409, 'Conflict', { error: { code: 'document_source_unavailable' } });
      });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryLibraryBrowser
          access={{ ...fullAccess, ...(reader ? { readDocuments: true } : {}) }}
          installationId="sample"
          identity="owner"
          onSettings={vi.fn()}
        />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('tab', { name: '文档' }));
    fireEvent.click(await screen.findByRole('button', { name: '灯塔.md' }));
    await screen.findByRole('heading', { name: '值守记录' });
    expect(screen.getByRole('heading', { name: '索引片段' })).toBeTruthy();
    expect(apiCommand).toHaveBeenLastCalledWith(
      expect.stringContaining('/sample/library-content'),
      { view: 'passages', query: '灯塔', source },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(
      vi
        .mocked(apiCommand)
        .mock.calls.some(([, payload]) => (payload as { view: string }).view === 'document')
    ).toBe(reader);
    const header = within(screen.getByRole('heading', { name: '灯塔.md' }).closest('header')!);
    const input = header.getByRole('textbox', { name: '在这份文档中搜索' });
    fireEvent.change(input, { target: { value: '航海日志' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await screen.findByText('无法定位这份文档的索引来源');
    expect(screen.queryByRole('button', { name: '连接设置' })).toBeNull();
    expect((input as HTMLInputElement).value).toBe('航海日志');
    expect(apiCommand).toHaveBeenLastCalledWith(
      expect.stringContaining('/sample/library-content'),
      { view: 'passages', query: '航海日志', source },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    vi.mocked(apiCommand).mockResolvedValueOnce({
      view: 'passages',
      results: [{ id: 'chunk', text: '守塔人每天填写航海日志。', source: 'notes/灯塔.md' }]
    });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('航海日志', { selector: 'mark' });
    expect(screen.getByText('航海日志', { selector: 'mark' }).parentElement?.textContent).toBe(
      '守塔人每天填写航海日志。'
    );
    fireEvent.click(screen.getByRole('button', { name: '返回阅读' }));
    await screen.findByRole('heading', { name: '值守记录' });
    fireEvent.click(header.getByRole('button', { name: '返回文档目录' }));
    const note = await screen.findByRole('button', { name: '灯塔.md' });
    expect(document.activeElement).toBe(note);
  }
);

it('opens Markdown from the authorized document and continues reading the same version', async () => {
  const version = 'sha256:' + 'a'.repeat(64);
  const source = 'notes/手册.md';
  const first =
    '# 使用手册\n\n## 准备\n\n检查设备。\n\n![现场图片](https://example.com/private.png)\n';
  vi.mocked(apiCommand)
    .mockClear()
    .mockImplementation(async (_path, request) => {
      const input = request as { view: string; cursor?: { offset: number; version: string } };
      if (input.view === 'documents')
        return { view: 'documents', items: [{ source, path: source, size: 200 }] };
      if (input.view === 'document')
        return input.cursor
          ? {
              view: 'document',
              text: '\n## 检查完成\n\n记录结果。',
              offset: 100,
              version,
              next: null
            }
          : { view: 'document', text: first, offset: 0, version, next: { offset: 100, version } };
      throw new Error('unexpected request');
    });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="sample"
        identity="owner"
        access={{
          ...fullAccess,
          sections: ['passages', 'skills'],
          readDocuments: true,
          searchDocuments: false
        }}
      />
    </QueryClientProvider>
  );
  expect(screen.queryByRole('tab', { name: '技能' })).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '手册.md' }));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: '手册.md' }));
  expect(await screen.findByRole('heading', { name: '准备' })).toBeTruthy();
  expect(screen.queryByRole('img', { name: '现场图片' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '继续阅读' }));
  expect(await screen.findByRole('heading', { name: '检查完成' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '准备' })).toBeTruthy();
  expect(vi.mocked(apiCommand).mock.calls.map(([, payload]) => payload)).toEqual([
    { view: 'documents' },
    { view: 'document', source },
    { view: 'document', source, cursor: { offset: 100, version } }
  ]);
});

it.each([false, true])(
  'retries a lost creation response with an edited draft: %s',
  async (edited) => {
    const id = '019b01d3-1000-7000-8000-000000000001';
    const entry = { title: '巡灯', context: '日落前', procedure: '检查灯芯' };
    const writes: unknown[] = [];
    vi.mocked(apiCommand).mockImplementation(async (_path, request) => {
      const input = request as { action?: string; view?: string; id?: string };
      if (input.view === 'graph')
        return { view: 'graph', nodes: 0, edges: 0, node_types: {}, relations: {} };
      if (input.action === 'list') return { items: [], next: null };
      if (input.action === 'create') {
        writes.push(request);
        if (writes.length === 1) throw new Error('response lost');
        return { id };
      }
      if (input.action === 'detail' && input.id === id) return { id, ...entry };
      throw new Error('unexpected request');
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryLibraryBrowser
          access={fullAccess}
          installationId="sample"
          identity="owner"
          onSettings={vi.fn()}
        />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('tab', { name: '经验' }));
    fireEvent.click(await screen.findByRole('button', { name: '记录经验' }));
    const title = screen.getByLabelText('经验名称');
    fireEvent.change(title, { target: { value: entry.title } });
    fireEvent.change(screen.getByLabelText('适用场景'), { target: { value: entry.context } });
    fireEvent.change(screen.getByLabelText('操作步骤'), { target: { value: entry.procedure } });
    const form = title.closest('form')!;
    fireEvent.submit(form);
    await screen.findByText('操作未完成，请重试');
    if (edited) fireEvent.change(title, { target: { value: '复查巡灯' } });
    fireEvent.submit(form);
    await screen.findByRole('heading', { name: entry.title });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual({
      action: 'create',
      experience: entry,
      idempotencyKey: expect.any(String)
    });
    const firstKey = (writes[0] as { idempotencyKey: string }).idempotencyKey;
    expect(writes[1]).toEqual({
      action: 'create',
      experience: { ...entry, title: edited ? '复查巡灯' : entry.title },
      idempotencyKey: edited ? expect.not.stringMatching(firstKey) : firstKey
    });
  }
);

it('opens the available experience list without requesting a missing graph or offering writes', async () => {
  vi.mocked(apiCommand).mockClear().mockResolvedValue({ items: [], next: null });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="limited"
        identity="owner"
        onSettings={vi.fn()}
        access={{ sections: ['experiences'], createExperience: false, saveSkill: false }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('暂无经验记录');
  expect(screen.getAllByRole('tab')).toHaveLength(1);
  expect(screen.getByRole('tab', { name: '经验' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('button', { name: '记录经验' })).toBeNull();
  expect(vi.mocked(apiCommand).mock.calls.map(([, payload]) => payload)).toEqual([
    { action: 'list' }
  ]);
});

it('opens a linked section directly and sends tab navigation to the router', async () => {
  const navigate = vi.fn();
  vi.mocked(apiCommand).mockResolvedValue({ view: 'documents', items: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        access={fullAccess}
        installationId="linked"
        identity="owner"
        requestedView="passages"
        onViewChange={navigate}
        onSettings={vi.fn()}
      />
    </QueryClientProvider>
  );
  expect(screen.getByRole('tab', { name: '文档', selected: true })).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledWith(
    expect.stringContaining('/linked/library-content'),
    { view: 'documents' },
    expect.any(Object)
  );
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }));
  expect(navigate).toHaveBeenCalledWith('memories');
});

it('pages through available memories and opens the selected record with its recall metadata', async () => {
  const hit = (index: number) => ({
    id: String(index),
    content: '交接记录 ' + index,
    kind: 'fact',
    person: '值班员',
    recallCount: 4
  });
  vi.mocked(apiCommand)
    .mockClear()
    .mockImplementation(async (_url, body) => ({
      view: 'memories',
      total: 21,
      results: (body as { offset?: number }).offset
        ? [hit(20)]
        : Array.from({ length: 20 }, (_, i) => hit(i))
    }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="paged"
        identity="owner"
        access={{ ...fullAccess, sections: ['memories'], listMemories: true }}
      />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  const record = await screen.findByRole('button', { name: /交接记录 20/ });
  expect(screen.getByText('第 2 页')).toBeTruthy();
  fireEvent.click(record);
  const drawer = within(await screen.findByRole('dialog', { name: '记忆详情' }));
  expect(drawer.getByText('召回次数').nextElementSibling?.textContent).toBe('4');
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '上一页' }));
  await screen.findByRole('button', { name: /交接记录 0/ });
});

it('keeps the statistics-only graph browsable without prompting for console credentials', async () => {
  vi.mocked(apiCommand)
    .mockClear()
    .mockResolvedValue({
      view: 'graph',
      nodes: 3,
      edges: 0,
      node_types: { entity: 3 },
      relations: {},
      consoleAuthorization: 'available'
    });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="independent"
        identity="owner"
        onSettings={vi.fn()}
        access={{ ...fullAccess, sections: ['graph'] }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('当前连接仅提供类型统计，可搜索实体查看关系。');
  expect(screen.queryByRole('button', { name: '授权读取全图' })).toBeNull();
});

it.each(['success', 'statistics', 'denied', 'interrupted', 'leave', 'switch'] as const)(
  'renders authorized graph frames from one request (%s)',
  async (outcome) => {
    const nodes = [
      { id: 'quay', label: '码头', type: '地点' },
      { id: 'boat', label: '渡轮', type: '船舶' }
    ];
    const edges = [{ source: 'boat', target: 'quay', relation: '停靠' }];
    const base = {
      view: 'graph',
      nodes: 2,
      edges: 1,
      node_types: { 地点: 1, 船舶: 1 },
      relations: { 停靠: 1 }
    };
    const full = { ...base, graph: { nodes, edges, truncated: false } };
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.mocked(apiResponse).mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              streams.push(c);
            }
          }),
          { headers: { 'Content-Type': 'application/x-ndjson' } }
        )
    );
    const send = async (message: unknown, end = false) => {
      const stream = streams.at(-1)!;
      const bytes = new TextEncoder().encode(JSON.stringify(message) + '\n');
      await act(async () => {
        // Split within the UTF-8 encoding of the first Chinese character.
        const cut = bytes.findIndex((b) => b >= 0x80) + 1;
        stream.enqueue(bytes.slice(0, cut));
        stream.enqueue(bytes.slice(cut));
        if (end) stream.close();
      });
    };
    const client = new QueryClient();
    const component = (identity: string) => (
      <QueryClientProvider client={client}>
        <MemoryLibraryBrowser
          installationId="graph"
          identity={identity}
          access={{ ...fullAccess, sections: ['graph', 'memories'] }}
        />
      </QueryClientProvider>
    );
    const rendered = render(component('owner'));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(apiResponse).toHaveBeenCalledWith(
      expect.stringContaining('/graph/library-content'),
      expect.objectContaining({
        body: { view: 'graph', complete: true },
        headers: { Accept: 'application/x-ndjson' }
      })
    );
    await send({
      preview:
        outcome === 'statistics'
          ? base
          : { ...base, graph: { nodes: nodes.slice(0, 1), edges: [], truncated: true } }
    });
    await screen.findByText('正在补齐关系图谱…');
    if (outcome !== 'statistics') expect(screen.getByRole('button', { name: '码头' })).toBeTruthy();
    if (outcome === 'leave' || outcome === 'switch') {
      const signal = vi.mocked(apiResponse).mock.calls[0]![1]?.signal;
      if (outcome === 'leave') fireEvent.click(screen.getByRole('tab', { name: '记忆' }));
      else rendered.rerender(component('other'));
      await waitFor(() => expect(signal?.aborted).toBe(true));
      expect(screen.queryByRole('button', { name: '码头' })).toBeNull();
      return;
    }
    if (outcome === 'denied' || outcome === 'interrupted') {
      if (outcome === 'denied')
        await send({ error: { status: 403, code: 'library_unavailable' } }, true);
      else await act(async () => streams[0]!.close());
      await screen.findByText(
        outcome === 'denied' ? '当前连接无法读取此内容' : '记忆库未能返回内容'
      );
      expect(screen.queryByRole('group', { name: '关系全图' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      await screen.findByText('正在读取内容…');
      expect(screen.queryByRole('button', { name: '码头' })).toBeNull();
      await send({ result: full }, true);
      await screen.findByRole('button', { name: '渡轮' });
      return;
    }
    await send({ preview: full });
    fireEvent.click(await screen.findByRole('button', { name: '渡轮' }));
    expect(await screen.findByRole('row', { name: '出向 停靠 码头 —' })).toBeTruthy();
    expect(
      client.getQueryState(['linkeemem-content', 'owner', 'graph', { view: 'graph' }])?.status
    ).toBe('pending');
    await send({ result: full }, true);
    await waitFor(() =>
      expect(
        client.getQueryState(['linkeemem-content', 'owner', 'graph', { view: 'graph' }])?.status
      ).toBe('success')
    );
    expect(apiResponse).toHaveBeenCalledTimes(1);
  }
);

it('finds an isolated entity inside the loaded full graph without issuing another MCP query', async () => {
  vi.mocked(apiCommand)
    .mockClear()
    .mockResolvedValue({
      view: 'graph',
      nodes: 1,
      edges: 0,
      node_types: { site: 1 },
      relations: {},
      graph: {
        nodes: [{ id: 'warehouse-A', type: 'site', label: '北库' }],
        edges: [],
        truncated: false
      }
    });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="island"
        identity="owner"
        access={{ ...fullAccess, sections: ['graph'] }}
      />
    </QueryClientProvider>
  );
  await screen.findByRole('group', { name: '关系全图' });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索实体' }), {
    target: { value: 'HOUSE-a' }
  });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  const card = await screen.findByText('北库', { selector: 'strong' });
  fireEvent.click(card);
  expect(await screen.findByRole('heading', { name: '北库' })).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledTimes(1);
});

it('opens settings or retries when the saved console grant cannot read the graph', async () => {
  vi.mocked(apiCommand)
    .mockReset()
    .mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { error: { code: 'console_graph_unavailable' } })
    )
    .mockResolvedValue({ view: 'graph', nodes: 0, edges: 0, node_types: {}, relations: {} });
  const settings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="independent"
        identity="owner"
        onSettings={settings}
        access={{ ...fullAccess, sections: ['graph'] }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('无法从控制台读取全图。请重试，或在连接设置中更换已失效的令牌。');
  fireEvent.click(screen.getByRole('button', { name: '连接设置' }));
  expect(settings).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('图谱中暂无实体');
});

it('opens and traverses a real neighborhood from search when the graph only has statistics', async () => {
  const found = [
    { id: 'hub', label: '河港', type: '地点' },
    { id: 'ferry', label: '渡轮', type: '船舶' }
  ];
  const edge = { source: 'ferry', target: 'hub', relation: '停靠', weight: 0 };
  vi.mocked(apiCommand)
    .mockReset()
    .mockImplementation(async (_path, payload) => {
      const request = payload as { view: string; entity?: string };
      if (request.view === 'graph')
        return { view: 'graph', nodes: 9, edges: 13, relations: {}, node_types: { 地点: 5 } };
      if (request.view === 'entities') return { view: 'entities', entities: found };
      if (request.view === 'neighbors')
        return { view: 'neighbors', entity: request.entity, truncated: false, edges: [edge] };
      throw new Error('unexpected request');
    });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryLibraryBrowser
        installationId="stats-only"
        identity="one-owner"
        access={{ ...fullAccess, sections: ['graph'] }}
      />
    </QueryClientProvider>
  );
  await screen.findByText('当前连接仅提供类型统计，可搜索实体查看关系。');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索实体' }), { target: { value: '河' } });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  fireEvent.click(await screen.findByRole('button', { name: '河港' }));
  let canvas = within(await screen.findByRole('group', { name: '实体邻域' }));
  expect(canvas.getByRole('button', { name: '河港' }).getAttribute('aria-pressed')).toBe('true');
  expect(canvas.getByRole('button', { name: '渡轮' }).querySelector('title')?.textContent).toBe(
    '渡轮 · 船舶'
  );
  expect(screen.getByRole('row', { name: '入向 停靠 渡轮 0' })).toBeTruthy();
  fireEvent.click(canvas.getByRole('button', { name: '渡轮' }));
  await screen.findByRole('heading', { name: '渡轮' });
  canvas = within(screen.getByRole('group', { name: '实体邻域' }));
  expect(canvas.getByRole('button', { name: '渡轮' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('row', { name: '出向 停靠 河港 0' })).toBeTruthy();
  expect(vi.mocked(apiCommand).mock.calls.map(([, body]) => body)).toEqual([
    { view: 'graph', complete: true },
    { view: 'entities', query: '河' },
    { view: 'neighbors', entity: 'hub' },
    { view: 'neighbors', entity: 'ferry' }
  ]);
});
