import { useContext } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import * as api from '@keeco/shared/api/client';
import { UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import type { SessionItemView } from '../session/types';
import { useSessionExtensions } from '../session/useSessionExtensions';
import { ApplicationUIProvider } from './runtime';
import { ClientModuleLoader, type ClientModuleDescriptor } from './clientModules';

vi.mock('@keeco/shared/auth', async (original) => ({
  ...(await original<typeof import('@keeco/shared/auth')>()),
  useAuth: () => ({ status: 'authenticated', user: { accountId: 'owner', tenantId: 'tenant' } })
}));

function descriptor(n: number, dependencies: string[] = []): ClientModuleDescriptor {
  return {
    installationId: '01960d4d-6400-7000-8000-00000000000' + n,
    moduleId: 'module-' + n,
    version: '1.0.0',
    generation: 'original',
    format: 'keeco-client-v1',
    entry: 'client.js',
    assets: [
      {
        path: 'client.js',
        url: '/api/v1/plugins/client-assets/client.js',
        kind: 'script',
        integrity: 'sha256-' + 'a'.repeat(43) + '='
      }
    ],
    dependencies,
    external: []
  };
}

function Conversation({ sessionId, item }: { sessionId: string; item: SessionItemView }) {
  const available = useContext(UIAvailabilityContext);
  const ui = useSessionExtensions({ scopeKey: sessionId, sessionId, items: { call: item } });
  return (
    <>
      {available?.ready && <span>ready</span>}
      {ui.surface}
    </>
  );
}

it('loads only the called installation and its dependencies, then releases them on navigation or revocation', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const plugin = descriptor(1, ['module-2']);
  const provider = descriptor(2);
  const unused = descriptor(3);
  const snapshot = {
    bindings: ['keeco.meeting', 'keeco.office', 'keeco.creation', 'keeco.connections'].map(
      (pluginKey) => ({ pluginKey, active: true, generation: 'one', version: '0.1.0' })
    ),
    modules: [plugin, provider, unused]
  };
  const metadata = vi.spyOn(api, 'apiQuery').mockResolvedValue(snapshot);
  const read = vi.spyOn(api, 'apiRequest').mockResolvedValue({});
  const get = vi.spyOn(api, 'apiGet').mockResolvedValue({});
  const disposed: string[] = [];
  const load = vi
    .spyOn(ClientModuleLoader.prototype, 'load')
    .mockImplementation(async (module) => ({
      exports: { apply() {} },
      dispose: () => {
        disposed.push(module.moduleId);
      }
    }));
  const tree = (
    sessionId: string,
    status: string,
    tool = 'plugin.native-' + plugin.installationId
  ) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <ApplicationUIProvider synchronize>
          <Conversation
            sessionId={sessionId}
            item={{
              sessionId: 'one',
              kind: 'call',
              itemId: 'call',
              revision: 1,
              throughCursor: '1',
              audience: 'members',
              parentItemId: null,
              payload: { kind: 'tool', tool, status }
            }}
          />
        </ApplicationUIProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree('one', 'running', 'files.read'));
  try {
    await screen.findByText('ready');
    view.rerender(tree('one', 'waiting'));
    await act(() => client.invalidateQueries({ queryKey: ['ui-plugin-state'] }));
    expect(metadata.mock.calls.every(([path]) => path === '/api/v1/ui-plugins')).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    view.rerender(tree('one', 'running'));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load.mock.calls.map(([module]) => module.moduleId)).toEqual(['module-2', 'module-1']);
    view.rerender(tree('two', 'running'));
    await waitFor(() => expect(disposed).toEqual(['module-1', 'module-2']));
    view.rerender(tree('one', 'succeeded'));
    await act(() => client.invalidateQueries({ queryKey: ['ui-plugin-state'] }));
    expect(load).toHaveBeenCalledTimes(2);
    view.rerender(tree('one', 'running'));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    metadata.mockResolvedValue({ ...snapshot, modules: [provider, unused] });
    await act(() => client.invalidateQueries({ queryKey: ['ui-plugin-state'] }));
    await waitFor(() => expect(disposed).toHaveLength(4));
    expect(load).toHaveBeenCalledTimes(4);
  } finally {
    view.unmount();
    client.clear();
    vi.restoreAllMocks();
  }
});

it('starts an approved native root with its providers and retires it on revocation without a session', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const plugin = descriptor(1);
  plugin.immediately = true;
  const provider = descriptor(2);
  plugin.requires = [{ id: provider.moduleId, version: '^1.0.0' }];
  const decoration = descriptor(3);
  decoration.format = 'dsh-client-v1';
  decoration.immediately = true;
  const metadata = vi.spyOn(api, 'apiQuery').mockResolvedValue({ bindings: [], modules: [] });
  const trace: string[] = [];
  vi.spyOn(ClientModuleLoader.prototype, 'load').mockImplementation(async (module) => {
    trace.push('load:' + module.moduleId);
    return {
      exports: { apply() {} },
      dispose() {
        trace.push('release:' + module.moduleId);
      }
    };
  });
  const view = render(
    <QueryClientProvider client={client}>
      <ApplicationUIProvider synchronize>
        <span>host</span>
      </ApplicationUIProvider>
    </QueryClientProvider>
  );
  const update = async (...modules: ClientModuleDescriptor[]) => {
    metadata.mockResolvedValue({ bindings: [], modules });
    await act(() => client.invalidateQueries({ queryKey: ['ui-plugin-state'] }));
  };
  try {
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await update(plugin, provider, decoration);
    await waitFor(() => expect(trace).toEqual(['load:module-2', 'load:module-1']));
    await update(provider, decoration);
    await waitFor(() => expect(trace.slice(2)).toEqual(['release:module-1', 'release:module-2']));
  } finally {
    view.unmount();
    client.clear();
    vi.restoreAllMocks();
  }
});
