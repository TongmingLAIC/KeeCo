import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import { createApplicationUI } from './runtime';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
const api = vi.hoisted(() => vi.fn());
const registrations = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiQuery: api, apiGet: registrations }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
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
        'linkeemem.shortcut',
        'linkeemem.libraries',
        'memory.calls',
        'memory.project',
        'memory.preview',
        'model-routing.settings',
        'automation.directory',
        'automation.preview'
      ].sort()
    );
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

it('offers a materials shortcut only while the plugin and an owned library are available', async () => {
  const runtime = createApplicationUI();
  const client = new QueryClient();
  const key = ['custom-mcp-connectors', 'linkeemem', undefined, 'owner'];
  const slot = 'memory.catalog.action';
  const shortcut = () => screen.queryByRole('link', { name: 'LinkeeMem 记忆库' });
  registrations.mockResolvedValue({ connections: [{ canBrowse: false, status: 'active' }] });
  try {
    await runtime.ready;
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <UISurfaceProvider value={runtime.registry}>
            <PluginSurface slot={slot} />
          </UISurfaceProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    expect(shortcut()).toBeNull();
    expect(registrations).not.toHaveBeenCalled();
    await act(() =>
      runtime.reconcile({
        bindings: [
          { pluginKey: 'keeco.memory', version: '0.1.0', active: true, generation: 'memory' }
        ]
      })
    );
    await waitFor(() => expect(client.getQueryState(key)?.status).toBe('success'));
    expect(shortcut()).toBeNull();
    registrations.mockResolvedValue({ connections: [{ canBrowse: true, status: 'active' }] });
    await act(() => client.invalidateQueries({ queryKey: key }));
    expect(
      (await screen.findByRole('link', { name: 'LinkeeMem 记忆库' })).getAttribute('href')
    ).toBe('/market/plugins?section=linkeemem');
    registrations.mockResolvedValue({ connections: [{ canBrowse: false, status: 'active' }] });
    await act(() => client.invalidateQueries({ queryKey: key }));
    await waitFor(() => expect(shortcut()).toBeNull());
    expect(
      registrations.mock.calls.every(
        ([path]) => path === '/api/v1/standard-plugins/mcp-registrations'
      )
    ).toBe(true);
  } finally {
    cleanup();
    client.clear();
    await runtime.dispose();
  }
});
