import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import { createApplicationUI } from './runtime';
import { MemoryWorkspaceSurface } from '@keeco/plugins/memory/client/marketRoute';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
const api = vi.hoisted(() => vi.fn());
const registrations = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiQuery: api, apiGet: registrations }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
afterEach(() => {
  cleanup();
  api.mockReset();
  registrations.mockReset();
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
        'model-routing.settings',
        'automation.directory',
        'automation.preview'
      ].sort()
    );
    // The project panel is a typed slot, which the surface snapshot does not list.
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
    registrations.mockResolvedValue({
      connections: [
        { installationId: 'sample', name: '项目资料库', canBrowse: true, status: 'active' }
      ]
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
