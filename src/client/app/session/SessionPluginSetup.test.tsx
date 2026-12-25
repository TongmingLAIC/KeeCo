import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { SessionConnectionRequiredCard } from '@keeco/shared/pluginUI/workspaceConnections';
import { withConnectionClock } from '@keeco/shared/pluginUI/connectionDeadline';
import { ConnectionPluginSetup, SessionPluginSetup } from './SessionPluginSetup';

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn(),
  apiCommand: vi.fn()
}));

const offer = {
  name: 'GitHub',
  key: 'github',
  packageKey: '@keeco/plugins/github',
  digest: 'sha256:' + 'a'.repeat(64),
  version: '1.0.0',
  components: [{ kind: 'bundle-host' }],
  origin: 'builtin',
  declaredConnections: [{ id: 'github' }]
};
const request: ConnectionInteractionView = {
  id: 'request',
  runId: 'run',
  callId: 'call',
  revision: 1,
  requestDigest: 'sha256:' + 'b'.repeat(64),
  status: 'pending',
  selection: null,
  ready: false,
  expiresAt: '2030-01-01T00:00:00Z',
  requirement: {
    providerId: 'github',
    providerTitle: 'GitHub',
    connectorId: 'github',
    operationId: 'repositories',
    operationTitle: '查看仓库列表',
    operationVersion: '1.0.0',
    requestedScopes: [],
    reason: 'none',
    candidates: []
  }
};
const get = vi.mocked(apiGet);
const command = vi.mocked(apiCommand);
const respond = vi.fn();

function catalog(state?: 'installed_disabled' | 'active', digest = offer.digest) {
  const packageId = digest === offer.digest ? 'current' : 'old';
  return {
    packages: [],
    builtins: [offer],
    installations: state
      ? [
          {
            installation: {
              id: 'inst',
              packageId,
              scopeKind: 'user',
              observedState: state,
              controlVersion: packageId === 'old' ? 1 : state === 'active' ? 3 : 2
            },
            revision: {
              packageKey: offer.packageKey,
              packageId,
              originalVersion: offer.version,
              digest,
              components: offer.components
            },
            codeApproved: state === 'active',
            control: { phase: 'idle' }
          }
        ]
      : []
  };
}

function setup() {
  const client = new QueryClient();
  return (ownerId = 'local', catalogId?: string, value = request) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AuthContext.Provider
          value={{ user: { kind: 'local-owner', ownerId } } as AuthContextValue}
        >
          {catalogId ? (
            <SessionPluginSetup catalogId={catalogId} fallback="查看详情" />
          ) : (
            <ConnectionPluginSetup request={value}>
              {(pluginStep) => (
                <SessionConnectionRequiredCard
                  request={value}
                  pluginStep={pluginStep}
                  onSelect={vi.fn()}
                  onRespond={respond}
                />
              )}
            </ConnectionPluginSetup>
          )}
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('replaces a changed release before starting the native authorization, then answers only after consent', async () => {
  const replace = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({
    location: { replace },
    close: vi.fn()
  } as unknown as Window);
  let plugins = catalog('installed_disabled', 'sha256:' + 'c'.repeat(64));
  let phase = 'idle';
  const grant = {
    attemptId: 'attempt',
    authorizeUrl: 'https://github.com/login/oauth/authorize?state=example'
  };
  const authorization = '/api/v1/connectors/github/authorization';
  get.mockImplementation(async (path) =>
    path === authorization
      ? { available: true, mode: 'github-app', phase, ...(phase !== 'idle' && grant) }
      : plugins
  );
  command.mockImplementation(async (path, input) => {
    if (path.endsWith('/install') || path.endsWith('/enable')) {
      plugins = catalog(path.endsWith('/install') ? 'installed_disabled' : 'active');
      return plugins.installations[0]!.installation;
    }
    if (path === authorization && (input as { action: string }).action === 'start') {
      phase = 'pending';
      return grant;
    }
    return { connection: { connectorId: 'github', connectionId: 'authorized' } };
  });
  render(setup()(), { reactStrictMode: true });
  const button = await screen.findByRole('button', { name: '更换并启用' });
  expect(screen.getByText(/GitHub 1.0.0 的安装包已变化/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '连接并继续' })).toBeNull();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(button);
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('等待 GitHub 授权', {}, { timeout: 4000 });
  expect(dialog.queryByRole('textbox')).toBeNull();
  expect(command.mock.calls.map(([path]) => path)).toEqual([
    '/api/v1/standard-plugins/builtins/github/install',
    '/api/v1/standard-plugins/installations/inst/enable',
    authorization
  ]);
  expect(replace).toHaveBeenCalledExactlyOnceWith(grant.authorizeUrl);
  expect(respond).not.toHaveBeenCalled();
  phase = 'ready';
  fireEvent.focus(window);
  await waitFor(() =>
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      kind: 'selected',
      selection: { kind: 'local', connectionId: 'authorized' }
    })
  );
});

it('keeps a failed install pending and lets the user retry from the refreshed state', async () => {
  const close = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
  get.mockResolvedValue(catalog());
  command.mockRejectedValueOnce(new Error('private host message'));
  render(setup()());
  fireEvent.click(await screen.findByRole('button', { name: '安装并继续' }));
  expect((await screen.findByRole('alert')).textContent).not.toContain('private host message');
  expect(close).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['owner change', 'expiry'])(
  'stops before enablement on %s during installation',
  async (change) => {
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
    const disabled = catalog('installed_disabled');
    let finish!: () => void;
    const receipt = new Promise((resolve) => {
      finish = () => resolve(disabled.installations[0]!.installation);
    });
    get.mockResolvedValue(catalog());
    command.mockReturnValueOnce(receipt);
    const view = setup();
    const { rerender } = render(view());
    fireEvent.click(await screen.findByRole('button', { name: '安装并继续' }));
    await waitFor(() => expect(command).toHaveBeenCalledOnce());
    get.mockResolvedValue(disabled);
    if (change === 'owner change') rerender(view('other-owner'));
    else rerender(view('local', undefined, { ...request, status: 'expired' }));
    finish();
    if (change === 'owner change') await screen.findByRole('button', { name: '启用并继续' });
    else await screen.findByText('连接请求已过期');
    expect(close).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
  }
);

it('preserves the account choice through plugin setup when the client clock is ahead of the server', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  get.mockResolvedValue(catalog('installed_disabled'));
  command.mockImplementation(async () => {
    get.mockResolvedValue(catalog('active'));
    return {};
  });
  render(
    setup()(
      'local',
      undefined,
      withConnectionClock(
        {
          ...request,
          expiresAt: '2000-01-01T00:01:00Z',
          requirement: {
            ...request.requirement,
            reason: 'choose',
            candidates: [
              {
                kind: 'local',
                connectionId: 'existing',
                label: '工作账号',
                serviceAuthorization: true
              }
            ]
          }
        },
        () => Date.parse('2000-01-01T00:00:00Z')
      )
    )
  );
  fireEvent.click(await screen.findByRole('button', { name: '启用并继续' }));
  await screen.findByRole('radio', { name: '工作账号' });
  expect(open).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalled();
});

it('blocks an expired action even when the local clock is behind the server', async () => {
  let now = Date.parse(request.expiresAt) - 60_000;
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  get.mockResolvedValue(catalog('installed_disabled'));
  render(
    setup()(
      'local',
      undefined,
      withConnectionClock(request, () => now)
    )
  );
  const button = await screen.findByRole('button', { name: '启用并继续' });
  now += 60_000;
  fireEvent.click(button);
  expect(open).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
});

it('enables a catalog result in place without starting account authorization', async () => {
  get.mockResolvedValue(catalog('installed_disabled'));
  command.mockImplementation(async () => {
    get.mockResolvedValue(catalog('active'));
    return {};
  });
  render(setup()('local', offer.packageKey));
  fireEvent.click(await screen.findByRole('button', { name: '启用插件' }));
  await screen.findByText('插件已启用，可以继续使用。');
  expect(command).toHaveBeenCalledOnce();
  expect(command.mock.calls[0]?.[0]).toBe('/api/v1/standard-plugins/installations/inst/enable');
});
