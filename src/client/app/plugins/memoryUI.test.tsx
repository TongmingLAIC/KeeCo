import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import { createApplicationUI } from './runtime';
import { MemoryWorkspaceSurface } from '@keeco/plugins/memory/client/marketRoute';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
const api = vi.hoisted(() => vi.fn());
const registrations = vi.hoisted(() => vi.fn());
const commands = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({
  apiQuery: api,
  apiGet: registrations,
  apiCommand: commands,
  apiResponse: vi.fn(async () =>
    Response.json({ view: 'graph', nodes: 0, edges: 0, node_types: {}, relations: {} })
  )
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
afterEach(() => {
  cleanup();
  api.mockReset();
  registrations.mockReset();
  commands.mockReset();
});
it('memory owns its call, project and preview surfaces and unload cancels an open call record request', async () => {
  const runtime = createApplicationUI({
    bindings: ['keeco.memory', 'keeco.model-routing', 'keeco.automation'].map((pluginKey) => ({
      pluginKey,
      version: '0.1.0',
      active: true,
      generation: 'test-owned'
    }))
  });
  try {
    await runtime.ready;
    expect(
      runtime.registry.core
        .snapshot()
        .map((entry) => entry.id)
        .sort()
    ).toEqual(
      [
        'linkeemem.workspace',
        'memory.calls',
        'memory.preview',
        'memory.project',
        'model-routing',
        'model-routing-records',
        'automation.directory',
        'automation.preview',
        'keeco.automation.tasks'
      ].sort()
    );
    // The project panel is a typed slot.
    expect(
      runtime.registry.core
        .snapshot()
        .filter((entry) => entry.name === 'project.panel')
        .map((entry) => [entry.id, entry.legacy])
    ).toEqual([['memory.project', false]]);
    let options: { signal: AbortSignal } | undefined;
    api.mockImplementation((_path, requestOptions) => {
      options = requestOptions;
      return new Promise(() => {});
    });
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <UISurfaceProvider value={runtime.registry}>
          <PluginSurface
            slot="session.event"
            event={{ kind: 'memory', sessionId: 'session', callItemId: 'model' }}
          />
        </UISurfaceProvider>
      </ConfigProvider>
    );
    const details = (await screen.findByText('已载入记忆')).closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    await waitFor(() => expect(api).toHaveBeenCalledOnce());
    expect(api.mock.calls[0]?.[0]).toContain('/memory-calls/model');
    expect(options?.signal.aborted).toBe(false);
    await act(async () => {
      await runtime.dispose();
    });
    expect(options?.signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: '使用的记忆' })).toBeNull();
  } finally {
    await runtime.dispose();
  }
});

it.each(['keeco.memory', 'linkeemem'])(
  'renders the same materials workspace for %s and unloads it with its owner',
  async (pluginKey) => {
    const runtime = createApplicationUI();
    const client = new QueryClient();
    let finishRead!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    registrations.mockImplementation(async () => {
      await pending;
      return {
        connections: [
          { installationId: 'sample', name: '项目资料库', canBrowse: true, status: 'active' }
        ]
      };
    });
    try {
      await runtime.ready;
      render(
        <MemoryRouter initialEntries={['/memory/personal?section=libraries']}>
          <QueryClientProvider client={client}>
            <UISurfaceProvider value={runtime.registry}>
              <MemoryWorkspaceSurface />
            </UISurfaceProvider>
          </QueryClientProvider>
        </MemoryRouter>
      );
      expect(registrations).not.toHaveBeenCalled();
      await act(() =>
        runtime.reconcile({
          bindings: [{ pluginKey, version: '0.1.0', active: true, generation: 'sample' }]
        })
      );
      expect(await screen.findByRole('heading', { name: '全部记忆库' })).toBeTruthy();
      expect(screen.getByText('正在读取连接配置…')).toBeTruthy();
      finishRead();
      expect((await screen.findByRole('link', { name: '项目资料库' })).getAttribute('href')).toBe(
        '/memory/personal?library=sample'
      );
      expect(screen.getByRole('link', { name: '资料' }).getAttribute('href')).toBe('/files');
      await act(() => runtime.reconcile({ bindings: [] }));
      expect(screen.queryByRole('link', { name: '项目资料库' })).toBeNull();
    } finally {
      cleanup();
      client.clear();
      await runtime.dispose();
    }
  }
);

it('keeps the library header and tabs usable while the selected tab loads', async () => {
  const runtime = createApplicationUI({
    bindings: [{ pluginKey: 'linkeemem', version: '0.1.0', active: true, generation: 'sample' }]
  });
  const client = new QueryClient();
  registrations.mockResolvedValue({
    connections: [
      {
        installationId: 'sample',
        name: '项目资料库',
        canBrowse: true,
        status: 'active',
        access: {
          sections: ['graph', 'memories', 'passages'],
          createExperience: false,
          saveSkill: false
        }
      }
    ]
  });
  let finishLoading!: () => void;
  const documents = new Promise<void>((resolve) => {
    finishLoading = resolve;
  }).then(() => ({ view: 'documents', items: [] }));
  commands.mockReturnValue(documents);

  function LibraryRoute() {
    const { key } = useLocation();
    return (
      <PageErrorBoundary resetKey={key}>
        <MemoryWorkspaceSurface />
      </PageErrorBoundary>
    );
  }

  try {
    await runtime.ready;
    render(
      <MemoryRouter
        initialEntries={['/market/plugins?plugin=linkeemem&panel=memory&library=sample']}
      >
        <QueryClientProvider client={client}>
          <UISurfaceProvider value={runtime.registry}>
            <LibraryRoute />
          </UISurfaceProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    await screen.findByText('图谱中暂无实体');
    const title = screen.getByRole('heading', { name: '项目资料库' });
    const settings = screen.getByRole('button', { name: '连接设置' });
    const tab = screen.getByRole('tab', { name: '文档' });

    fireEvent.click(tab);
    expect(screen.getByRole('tab', { name: '文档', selected: true })).toBe(tab);
    expect(screen.getByRole('heading', { name: '项目资料库' })).toBe(title);
    expect(screen.getByRole('button', { name: '连接设置' })).toBe(settings);
    expect(screen.getByRole('textbox', { name: '搜索文档片段' })).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getByRole('status').textContent).toContain(
      '正在读取内容'
    );

    fireEvent.keyDown(tab, { key: 'ArrowLeft' });
    const memories = screen.getByRole('tab', { name: '记忆', selected: true });
    expect(document.activeElement).toBe(memories);
    fireEvent.keyDown(memories, { key: 'ArrowRight' });
    finishLoading();
    await screen.findByText('库中暂无笔记或上传文档');
  } finally {
    cleanup();
    client.clear();
    await runtime.dispose();
  }
});
