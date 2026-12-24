import { tencentMeetingAccountPresentation } from '../../tencent-meeting/client/accounts';
import { giteeAccountPresentation } from '../../gitee/client/accounts';
import { githubAccountPresentation } from '../../github/client/accounts';
import { ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PluginServiceAccounts } from './PluginServiceAccounts';
import { PluginConnectionOverview } from '@keeco/components/advanced/market/PluginAccountRow';
const request = vi.hoisted(() => vi.fn());
const owner = '019a15af-3605-7401-91ec-ffc8191cc668';
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: { accountId: owner } }) }));
vi.mock('@keeco/shared/api/client', () => ({
  apiRequest: request,
  apiGet: request,
  apiCommand: request
}));
const connection = {
  kind: 'service',
  connectorId: 'gitee',
  connectionId: '019a15af-3605-7400-91ec-ffc8191cc668',
  ownerAccountId: owner,
  visibility: 'personal',
  status: 'expired',
  accountLabel: 'Gitee · owner',
  grantedOperations: ['repositories'],
  connectedAt: '2026-10-21T00:00:00Z',
  expiresAt: null
};
let rows: object[];
beforeEach(() => {
  rows = [connection];
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/connections') return { connections: rows };
    if (path === '/api/v1/connectors')
      return {
        connectors: [
          {
            connectorId: 'gitee',
            kind: 'service',
            title: 'Gitee',
            operations: [{ id: 'repositories', title: '读取仓库' }]
          }
        ]
      };
    if (path.endsWith('/authorization'))
      return {
        title: 'Gitee',
        authorizationEndpoint: 'https://gitee.com/oauth/authorize',
        available: true,
        phase: 'idle'
      };
    throw Error('unavailable');
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function setup(readOnly = false, compact = false, overview = false) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <PluginConnectionOverview.Provider
            value={overview ? { scope: 'Gitee 账号', permission: '写入需逐项确认。' } : null}
          >
            <PluginServiceAccounts
              provider="gitee"
              presentation={giteeAccountPresentation}
              readOnly={readOnly}
              compact={compact}
            />
          </PluginConnectionOverview.Provider>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}

async function accountAction(name: string, status: string) {
  setup(false, true, true);
  const section = within(await screen.findByRole('region', { name: '已连接的账号' }));
  const button = await section.findByRole('button', { name });
  expect(screen.getByRole('button', { name })).toBe(button);
  expect(section.getByRole('heading', { name: '连接与授权' })).toBeTruthy();
  expect(section.getByText(status)).toBeTruthy();
  return button;
}

it('keeps the only connect action and disconnected state in the account section', async () => {
  rows = [];
  fireEvent.click(await accountAction('连接账号', '未连接'));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(request.mock.calls.every(([, body]) => !body?.action)).toBe(true);
});

it('uses one management action when multiple accounts share the permissions dialog', async () => {
  rows = [
    connection,
    {
      ...connection,
      connectionId: '019a15af-3605-7400-91ec-ffc8191cc672',
      status: 'active',
      accountLabel: 'Gitee · second'
    }
  ];
  const manage = await accountAction('管理连接', '已连接');
  expect(screen.getByText('2 个账号')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /管理权限/ })).toBeNull();
  fireEvent.click(manage);
  const panel = within(await screen.findByRole('dialog'));
  expect(panel.getByText('second')).toBeTruthy();
  expect(panel.getByText('owner')).toBeTruthy();
  expect(panel.getByRole('button', { name: '连接另一个账号' })).toBeTruthy();
});

it('keeps an expired account out of the connected state and preserves its review and permission actions', async () => {
  const manage = await accountAction('管理连接', '授权已过期');
  expect(screen.getByText('Gitee 账号')).toBeTruthy();
  expect(screen.getByText('owner')).toBeTruthy();
  expect(screen.queryByText('已连接')).toBeNull();
  fireEvent.click(manage);
  const review = within(await screen.findByRole('dialog'));
  expect(review.getByText('owner')).toBeTruthy();
  expect(review.getByRole('button', { name: '重新授权' })).toBeTruthy();
  fireEvent.click(review.getByRole('button', { name: '完成' }));
  fireEvent.click(screen.getByRole('button', { name: /代码仓库访问权限.*管理权限/ }));
  expect(
    within(await screen.findByRole('dialog')).getByRole('button', { name: '连接另一个账号' })
  ).toBeTruthy();
  expect(request.mock.calls.every(([, body]) => !body?.action)).toBe(true);
});
it('keeps expired accounts recoverable through the fixed provider without claiming legacy OAuth', async () => {
  setup();
  await screen.findByText('owner');
  expect(screen.getByText('未记录')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByText('读取仓库')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByRole('button', { name: '重新授权 Gitee' })).toBeTruthy();
  expect(within(dialog).queryByRole('combobox')).toBeNull();
  expect(within(dialog).queryByLabelText('访问令牌')).toBeNull();
});
it('persists an active owner’s operation choice and reloads the account grant', async () => {
  rows = [{ ...connection, status: 'active', grantedOperations: [] }];
  const other = request.getMockImplementation()!;
  request.mockImplementation(async (path: string, body) => {
    if (path.endsWith('/operations')) {
      rows = [
        { ...connection, status: 'active', grantedOperations: body.allowed ? body.operations : [] }
      ];
      return {};
    }
    return other(path);
  });
  setup();
  const toggle = await screen.findByRole('switch', { name: '读取仓库' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(request).toHaveBeenCalledWith(
    '/api/v1/connections/' + connection.connectionId + '/operations',
    { operations: ['repositories'], allowed: true }
  );
});
it.each(['oauth-pkce', 'secret-input'])(
  'renews a %s grant through the same Gitee app and disables unknown methods',
  async (authMethod) => {
    const indexed = {
      connectionId: connection.connectionId,
      providerId: 'gitee',
      appId: 'original-app',
      displayLabel: 'Known grant',
      externalAccountId: null,
      authMethod,
      status: 'reauth_required',
      credentialRevision: 1,
      grantedScopes: ['read'],
      enabledOperations: [],
      expiresAt: null
    };
    rows = [
      indexed,
      {
        ...indexed,
        connectionId: 'other-grant',
        displayLabel: 'Unknown grant',
        authMethod: 'future-method'
      }
    ];
    const other = request.getMockImplementation()!;
    request.mockImplementation(async (path: string) => {
      if (path === '/api/v1/connections/providers')
        return {
          providers: [
            {
              providerId: 'gitee',
              title: 'Gitee',
              manifest: { authMethods: ['oauth-pkce'] },
              connectors: []
            }
          ]
        };
      return other(path);
    });
    setup();
    const buttonFor = (name: string) =>
      within(screen.getByText(name).closest('li')!).getByRole('button', { name: '重新授权' });
    await screen.findByText('Known grant');
    await waitFor(() => expect(buttonFor('Known grant').hasAttribute('disabled')).toBe(false));
    expect(buttonFor('Unknown grant').hasAttribute('disabled')).toBe(true);
    fireEvent.click(buttonFor('Known grant'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/api/v1/connections/attempts',
        expect.objectContaining({
          authMethod: 'oauth-pkce',
          appId: indexed.appId,
          connectionId: indexed.connectionId
        })
      )
    );
  }
);
it('isolates providers and leaves shared accounts read-only', async () => {
  rows = [
    {
      ...connection,
      visibility: 'organization',
      status: 'active',
      ownerAccountId: '019a15af-3605-7402-91ec-ffc8191cc668',
      authorizationMethod: 'oauth'
    },
    { ...connection, connectorId: 'github', accountLabel: 'Other provider' }
  ];
  setup();
  await screen.findByText('owner');
  expect(screen.getByText('企业共享')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText('Other provider')).toBeNull();
  expect(screen.queryByRole('button', { name: '重新授权' })).toBeNull();
  expect(screen.queryByRole('button', { name: '断开连接' })).toBeNull();
});
it('opens repositories for the chosen account when two accounts are connected', async () => {
  const second = {
    ...connection,
    status: 'active',
    connectionId: '019a15af-3605-7403-91ec-ffc8191cc668',
    accountLabel: 'Gitee · second'
  };
  rows = [{ ...connection, status: 'active' }, second];
  const handle = request.getMockImplementation()!;
  request.mockImplementation(async (path: string) =>
    path === '/api/v1/repositories' ? { repositories: [], hasMore: false } : handle(path)
  );
  setup();
  const account = (await screen.findByText('second')).closest('li')!;
  fireEvent.click(within(account).getByRole('button', { name: '代码仓库' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/v1/repositories',
      expect.objectContaining({
        query: expect.objectContaining({ connectionId: second.connectionId })
      })
    )
  );
});

it('shows a connected account and its operations in the read-only plugin view', async () => {
  rows = [{ ...connection, status: 'active' }];
  setup(true);
  await screen.findByText('owner');
  expect(screen.getByText('读取仓库')).toBeTruthy();
  for (const name of ['连接账号', '代码仓库', '重新授权', '断开连接'])
    expect(screen.queryByRole('button', { name })).toBeNull();
});

it('shows a recoverable read error rather than an empty account list', async () => {
  request.mockRejectedValue(Error('offline'));
  setup();
  await screen.findByText('账号授权暂时无法读取');
  expect(screen.queryByText('尚未连接账号')).toBeNull();
  expect(screen.getByRole('button', { name: '连接账号' }).hasAttribute('disabled')).toBe(true);
});

it('opens Tencent account management without offering or triggering meeting sync', async () => {
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/connections') return { connections: [] };
    if (path === '/api/v1/connectors')
      return {
        connectors: [{ connectorId: 'tencent-meeting-cli', kind: 'service', operations: [] }]
      };
    if (path === '/api/v1/connectors/tencent-meeting')
      return {
        available: true,
        phase: 'connected',
        connections: [{ id: 'existing', label: 'Tencent account', status: 'active' }]
      };
    throw Error('unavailable');
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PluginServiceAccounts
        provider="tencent-meeting"
        presentation={tencentMeetingAccountPresentation}
      />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '连接账号' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Tencent account');
  expect(within(dialog).getByText('已授权')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '同步会议' })).toBeNull();
  expect(request.mock.calls.every(([path]) => !String(path).includes('/sync'))).toBe(true);
});

it('uses a solid theme button for calendar setup in the authorization dialog', async () => {
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/connectors')
      return {
        connectors: [
          { connectorId: 'tencent-meeting-cli', kind: 'service', operations: [] },
          { connectorId: 'tencent-meeting-calendar', kind: 'service', operations: [] }
        ]
      };
    if (path === '/api/v1/connections' || path === '/api/v1/connectors/tencent-meeting/calendar')
      return { connections: [] };
    throw Error('unexpected request');
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <PluginServiceAccounts
            provider="tencent-meeting"
            presentation={tencentMeetingAccountPresentation}
            compact
          />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: /操作授权/ }));
  const setup = await within(await screen.findByRole('dialog', { name: '操作授权' })).findByRole(
    'button',
    { name: '配置日历同步' }
  );
  expect(setup.classList.contains('ant-btn-color-primary')).toBe(true);
  expect(setup.classList.contains('ant-btn-variant-solid')).toBe(true);
});

it('opens calendar sync directly from settings and keeps unavailable web authorization disabled', async () => {
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/connectors')
      return {
        connectors: [{ connectorId: 'tencent-meeting-calendar', kind: 'service', operations: [] }]
      };
    if (path === '/api/v1/connections' || path === '/api/v1/connectors/tencent-meeting/calendar')
      return { connections: [] };
    throw Error('unexpected request');
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PluginServiceAccounts
        provider="tencent-meeting"
        presentation={tencentMeetingAccountPresentation}
      />
    </QueryClientProvider>
  );
  const calendar = await screen.findByRole('button', { name: '使用日历同步' });
  expect(screen.getByRole('button', { name: '连接账号' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(calendar);
  const dialog = await screen.findByRole('dialog', { name: '腾讯会议日历同步' });
  expect(await within(dialog).findByLabelText('日历同步密码')).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: '授权腾讯会议' })).toBeNull();
  expect(request.mock.calls.every(([path]) => path !== '/api/v1/connectors/tencent-meeting')).toBe(
    true
  );
});

it('confirms a specific owner account and refreshes the list only after disconnect', async () => {
  rows = [{ ...connection, accountLabel: ':', status: 'active' }];
  const handle = request.getMockImplementation()!;
  const endpoint = '/api/v1/connections/' + connection.connectionId + '/disconnect';
  request.mockImplementation(async (path: string) => {
    if (path === endpoint) {
      rows = [];
      return {};
    }
    return handle(path);
  });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: '断开连接' }));
  let confirm = await screen.findByRole('dialog', { name: '断开「Gitee」的连接？' });
  fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls.some(([path]) => path === endpoint)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  confirm = await screen.findByRole('dialog');
  fireEvent.click(within(confirm).getByRole('button', { name: '断开连接' }));
  await screen.findByText('尚未连接账号');
  expect(request.mock.calls.filter(([path]) => path === endpoint)).toHaveLength(1);
});

it('keeps a repository account compact and reveals its real access in the permission panel', async () => {
  setup(false, true);
  await screen.findByText('owner');
  expect(screen.getByRole('button', { name: '连接另一个账号' })).toBeTruthy();
  expect(screen.queryByText('读取仓库')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /代码仓库访问权限.*管理权限/ }));
  expect(within(await screen.findByRole('dialog')).getByText('读取仓库')).toBeTruthy();
});

it('keeps a connected account manageable when service discovery fails and restores the connect action on retry', async () => {
  const original = request.getMockImplementation()!;
  let unavailable = true;
  request.mockImplementation(async (path, options) => {
    if (path === '/api/v1/connectors' && unavailable) throw Error('offline');
    return original(path, options);
  });
  setup(false, true);
  const section = within(await screen.findByRole('region', { name: '已连接的账号' }));
  await section.findByText('无法读取可连接的服务。');
  expect(section.getByRole('button', { name: /owner的更多操作/ })).toBeTruthy();
  expect(section.queryByRole('button', { name: '连接另一个账号' })).toBeNull();
  unavailable = false;
  fireEvent.click(section.getByRole('button', { name: '重试' }));
  expect(await section.findByRole('button', { name: '连接另一个账号' })).toBeTruthy();
});

it('opens GitHub web authorization once from the compact account button', async ({
  onTestFinished
}) => {
  const replace = vi.fn();
  const popup = { closed: false, close: vi.fn(), location: { replace } };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  onTestFinished(() => open.mockRestore());
  const path = '/api/v1/connectors/github/authorization';
  const authorizationEndpoint = 'https://github.com/login/oauth/authorize';
  const grant = { authorizeUrl: authorizationEndpoint + '?state=fixture', attemptId: 'fixture' };
  let started = false;
  request.mockImplementation(async (url, body) => {
    if (url === '/api/v1/connections') return { connections: [] };
    if (url === '/api/v1/connectors')
      return { connectors: [{ connectorId: 'github', kind: 'service', operations: [] }] };
    if (url !== path) throw Error('unexpected request');
    if (body?.action === 'start') {
      started = true;
      return grant;
    }
    return {
      available: true,
      title: 'GitHub',
      authorizationEndpoint,
      phase: started ? 'pending' : 'idle',
      ...(started && grant)
    };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PluginServiceAccounts provider="github" presentation={githubAccountPresentation} compact />
      </MemoryRouter>
    </QueryClientProvider>,
    { reactStrictMode: true }
  );
  const connect = await screen.findByRole('button', { name: '连接账号' });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(connect);
  expect(open).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank');
  expect(replace).not.toHaveBeenCalled();
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('等待 GitHub 授权');
  expect(dialog.queryByRole('button', { name: /检查/ })).toBeNull();
  expect(dialog.getByRole('link', { name: '重新打开' }).getAttribute('href')).toBe(
    grant.authorizeUrl
  );
  expect(request.mock.calls.filter(([, body]) => body?.action)).toEqual([
    [path, { action: 'start' }]
  ]);
  expect(replace).toHaveBeenCalledExactlyOnceWith(grant.authorizeUrl);
  expect(open).toHaveBeenCalledOnce();
  expect(popup.close).not.toHaveBeenCalled();
});

it('shows catalog consent before starting Gitee authorization and cancels without sending credentials', async () => {
  rows = [];
  setup(false, true);
  fireEvent.click(await screen.findByRole('button', { name: '连接账号' }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByRole('button', { name: '连接 Gitee' });
  expect(dialog.getByText('初次连接仅启用仓库和分支读取。')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls.some(([, body]) => body?.action === 'start')).toBe(false);
});

it('reviews the selected service account and cancels disconnection without revoking access', async () => {
  rows = [{ ...connection, status: 'active' }];
  setup(false, true);
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  const account = within(await screen.findByRole('dialog'));
  expect(account.getByText('读取仓库')).toBeTruthy();
  fireEvent.click(account.getByRole('button', { name: '断开连接' }));
  const confirm = within(await screen.findByRole('dialog', { name: '断开「owner」的连接？' }));
  fireEvent.click(confirm.getByRole('button', { name: '取消' }));
  expect(request.mock.calls.some(([path]) => path.endsWith('/disconnect'))).toBe(false);
  expect(account.getByText('读取仓库')).toBeTruthy();
});
