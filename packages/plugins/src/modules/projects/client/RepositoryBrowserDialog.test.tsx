import { RepositoryAuthorization } from './RepositoryAuthorization';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { RepositoryBrowserDialog } from './RepositoryBrowserDialog';
import { ConnectServiceForm } from '@keeco/plugins/connections/client/ConnectServiceForm';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { MemoryRouter } from 'react-router-dom';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
const connection = {
  kind: 'service',
  connectorId: 'github',
  connectionId: '019a15af-3605-7400-91ec-ffc8191cc668',
  ownerAccountId: '019a15af-3605-7401-91ec-ffc8191cc668',
  visibility: 'personal',
  status: 'active',
  accountLabel: 'GitHub · owner',
  grantedOperations: ['repositories', 'repository', 'branches'],
  connectedAt: '2026-10-21T00:00:00Z',
  expiresAt: null
};
const repo = {
  provider: 'github',
  externalId: '12',
  name: 'app',
  owner: 'owner',
  fullName: 'owner/app',
  description: '代码说明',
  private: true,
  archived: false,
  defaultBranch: 'main',
  webUrl: 'https://github.com/owner/app',
  cloneUrl: 'https://github.com/owner/app.git',
  updatedAt: null
};
function show(node: React.ReactNode, defaults = true) {
  if (defaults) {
    const original = vi.mocked(apiGet).getMockImplementation()!;
    vi.mocked(apiGet).mockImplementation(async (path, options) => {
      if (path === '/api/v1/connectors') {
        try {
          const supplied = await original(path, options);
          if (
            supplied &&
            typeof supplied === 'object' &&
            'connectors' in supplied &&
            Array.isArray(supplied.connectors) &&
            supplied.connectors.some((entry: { operations?: unknown }) =>
              Array.isArray(entry.operations)
            )
          )
            return supplied;
        } catch {
          /* Use the standard catalog fixture when this case exercises another endpoint. */
        }
        return {
          connectors: [
            {
              connectorId: 'github',
              title: 'GitHub',
              kind: 'service',
              operations: [{ id: 'repositories' }]
            },
            {
              connectorId: 'gitee',
              title: 'Gitee',
              kind: 'service',
              operations: [{ id: 'repositories' }]
            }
          ]
        };
      }
      const result = await original(path, options);
      if (path.endsWith('/authorization')) {
        const gitee = path.includes('/gitee/');
        return {
          title: gitee ? 'Gitee' : 'GitHub',
          authorizationEndpoint: gitee
            ? 'https://gitee.com/oauth/authorize'
            : 'https://github.com/login/oauth/authorize',
          ...(result as object)
        };
      }
      return result;
    });
  }

  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
      }
    >
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('browses real account-scoped repository and branch responses with explicit pagination', async () => {
  vi.mocked(apiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/connections')
      return {
        connections: [
          {
            providerId: 'github',
            providerTitle: 'GitHub',
            connectionId: 'native',
            appId: null,
            externalAccountId: null,
            authMethod: 'device-code',
            grantedScopes: [],
            enabledOperations: [],
            status: 'active',
            credentialRevision: 1,
            expiresAt: null
          },
          { ...connection, grantedOperations: [...connection.grantedOperations, 'tags'] }
        ]
      };
    if (path === '/api/v1/repositories/tags')
      return { tags: [{ name: 'v1', commit: 'b'.repeat(40) }], page: 1, hasMore: false };
    if (path === '/api/v1/repositories')
      return {
        repositories:
          Number(options?.query?.page) === 2
            ? [{ ...repo, externalId: '13', name: 'other', fullName: 'owner/other' }]
            : [repo],
        page: Number(options?.query?.page),
        hasMore: Number(options?.query?.page) === 1
      };
    if (path === '/api/v1/repositories/branches')
      return {
        branches: [{ name: 'feature/task', commit: 'a'.repeat(40), protected: true }],
        page: 1,
        hasMore: false
      };
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  await screen.findByText('owner/app');
  fireEvent.click(screen.getByRole('button', { name: '加载更多仓库' }));
  await screen.findByText('owner/other');
  expect(screen.getByText('owner/app')).toBeTruthy();
  fireEvent.click(screen.getByText('owner/app'));
  await screen.findByText('feature/task');
  expect(screen.getByRole('link', { name: '在 GitHub 打开仓库' }).getAttribute('href')).toBe(
    repo.webUrl
  );
  const branchCall = vi
    .mocked(apiGet)
    .mock.calls.find(([path]) => path === '/api/v1/repositories/branches');
  expect(vi.mocked(apiGet).mock.calls.some(([path]) => path.endsWith('/tags'))).toBe(false);
  fireEvent.click(screen.getByRole('tab', { name: '版本标签' }));
  await screen.findByText('v1');
  fireEvent.click(screen.getByRole('tab', { name: '发布版本' }));
  await screen.findByText('此账号尚未授权读取发布版本。');
  expect(vi.mocked(apiGet).mock.calls.some(([path]) => path.endsWith('/releases'))).toBe(false);
  expect(branchCall?.[1]?.query).toMatchObject({
    connectionId: connection.connectionId,
    provider: 'github',
    owner: 'owner',
    repo: 'app'
  });
});
it('shows when each repository was last updated in the list', async () => {
  const updated = { ...repo, updatedAt: '2026-11-02T03:04:00.000Z' };
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/connections') return { connections: [connection] };
    if (path === '/api/v1/repositories')
      return { repositories: [updated], page: 1, hasMore: false };
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  await screen.findByText('owner/app');
  expect(document.querySelector(`time[datetime="${updated.updatedAt}"]`)).not.toBeNull();
});

it('shows when a repository was last updated in its detail', async () => {
  const updated = { ...repo, updatedAt: '2026-11-02T03:04:00.000Z' };
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/connections') return { connections: [connection] };
    if (path === '/api/v1/repositories')
      return { repositories: [updated], page: 1, hasMore: false };
    if (path === '/api/v1/repositories/branches') return { branches: [], page: 1, hasMore: false };
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  fireEvent.click(await screen.findByText('owner/app'));
  await screen.findByRole('button', { name: '返回仓库' });
  // The host reports the repository's own last-update time; the detail must not
  // hide it, or the reader cannot judge how stale the repository is before cloning.
  expect(document.querySelector(`time[datetime="${updated.updatedAt}"]`)).not.toBeNull();
});

it('shows the clone URL so the repository can be cloned outside the app', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/connections') return { connections: [connection] };
    if (path === '/api/v1/repositories') return { repositories: [repo], page: 1, hasMore: false };
    if (path === '/api/v1/repositories/branches') return { branches: [], page: 1, hasMore: false };
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  fireEvent.click(await screen.findByText('owner/app'));
  await screen.findByRole('button', { name: '返回仓库' });
  // The host reports a clone URL; the detail must not hide it behind only the web URL.
  expect(
    document.querySelector('.tm-copyable-text[title="https://github.com/owner/app.git"]')
  ).not.toBeNull();
});

it('does not render an access failure as an empty repository list', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/connections') return { connections: [connection] };
    throw new Error('访问令牌没有权限');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  await screen.findByText('访问令牌没有权限');
  expect(screen.queryByText('此账号当前没有可读取的仓库。')).toBeNull();
  expect(screen.getByRole('button', { name: '重新授权' })).toBeTruthy();
});
it.each(['github', 'gitee'] as const)(
  'connects %s through browser consent without credential inputs',
  async (provider) => {
    let phase = 'idle';
    vi.spyOn(window, 'open').mockReturnValue(null);
    vi.mocked(apiGet).mockImplementation(async (path) =>
      path.endsWith('/authorization')
        ? { available: true, phase }
        : {
            connectors: [
              { connectorId: provider, title: provider === 'github' ? 'GitHub' : 'Gitee' }
            ]
          }
    );
    vi.mocked(apiCommand).mockImplementation(async (_path, body) => {
      if (typeof body !== 'object' || body === null || !('action' in body))
        throw new Error('Missing authorization action');
      if (body.action === 'start') {
        phase = 'ready';
        return {
          authorizeUrl:
            provider === 'github'
              ? 'https://github.com/login/oauth/authorize?state=fixture'
              : 'https://gitee.com/oauth/authorize?state=fixture'
        };
      }
      expect(body.action).toBe('complete');
      phase = 'connected';
      return { connection: { ...connection, connectorId: provider } };
    });
    const completed = vi.fn();
    show(
      <ConnectServiceForm
        authorization={RepositoryAuthorization}
        initialProvider={provider}
        onConnected={completed}
      />
    );
    const button = await screen.findByRole('button', {
      name: provider === 'github' ? '连接 GitHub' : '连接 Gitee'
    });
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    expect(screen.queryByLabelText('账号名称')).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(apiCommand).toHaveBeenCalledWith(`/api/v1/connectors/${provider}/authorization`, {
      action: 'complete',
      attemptId: undefined
    });
    expect(vi.mocked(apiCommand).mock.calls.every(([path]) => path !== '/api/v1/connections')).toBe(
      true
    );
  }
);
it('reauthorizes the existing connection through its provider and keeps credential entry unavailable', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.mocked(apiGet).mockResolvedValue({ available: true, phase: 'idle', connectors: [] });
  vi.mocked(apiCommand).mockResolvedValue({
    authorizeUrl: 'https://github.com/login/oauth/authorize?state=fixture'
  });
  show(
    <ConnectServiceForm
      authorization={RepositoryAuthorization}
      connection={{
        connectionId: connection.connectionId,
        provider: 'github',
        accountLabel: connection.accountLabel
      }}
      onConnected={vi.fn()}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '重新授权 GitHub' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith('/api/v1/connectors/github/authorization', {
      action: 'start',
      connectionId: connection.connectionId
    })
  );
  expect(screen.queryByLabelText('访问令牌')).toBeNull();
});

const linkedProjectId = '019a15af-3605-7402-91ec-ffc8191cc668';
const target = {
  provider: 'github',
  connectionId: connection.connectionId,
  externalId: repo.externalId,
  owner: repo.owner,
  repo: repo.name,
  branch: 'release/中文'
};
function repositoryLinkApi(
  options: { identity?: string; linked?: boolean; active?: boolean; transport?: boolean } = {}
) {
  let project = {
    id: linkedProjectId,
    revision: 4,
    repository: options.linked === false ? undefined : target
  };
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === `/api/v1/projects/${linkedProjectId}`) return { project };
    if (path === '/api/v1/connections')
      return { connections: options.active === false ? [] : [connection] };
    if (path === '/api/v1/repositories') return { repositories: [repo], hasMore: false, page: 1 };
    if (path === '/api/v1/repositories/entry')
      return { repository: { ...repo, externalId: options.identity ?? repo.externalId } };
    if (path === '/api/v1/repositories/branches') return { branches: [], hasMore: false, page: 1 };
    if (path === '/api/v1/connectors')
      return {
        connectors: options.transport
          ? [{ connectorId: 'github', operations: [{ id: 'push' }, { id: 'fetch' }] }]
          : []
      };
    if (path === '/api/v1/repository-clones') return { clones: [] };
    throw Error(`Unexpected ${path}`);
  });
  vi.mocked(apiCommand).mockImplementation(async (_path, body) => {
    const input = body as { repository: typeof target | null; expectedRevision: number };
    expect(input.expectedRevision).toBe(project.revision);
    project = {
      ...project,
      revision: project.revision + 1,
      repository: input.repository ?? undefined
    };
    return { project };
  });
}
it('offers the shared repository actions for server projects only when the host advertises transport', async () => {
  repositoryLinkApi({ transport: true });
  show(
    <RepositoryBrowserDialog
      open
      onClose={vi.fn()}
      project={{ id: linkedProjectId, local: false }}
    />
  );
  await screen.findByText('已关联此项目');
  await screen.findByRole('tab', { name: '推送项目' });
  expect(screen.getByRole('tab', { name: '获取更新' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('reopens the saved repository after verifying identity and preserves the preferred branch', async () => {
  repositoryLinkApi();
  show(
    <RepositoryBrowserDialog
      open
      onClose={vi.fn()}
      project={{ id: linkedProjectId, local: false }}
    />
  );
  await screen.findByText('已关联此项目');
  fireEvent.click(screen.getByRole('button', { name: '管理关联' }));
  expect((screen.getByRole('textbox', { name: '常用远端分支' }) as HTMLInputElement).value).toBe(
    'release/中文'
  );
  expect(screen.queryByRole('tab', { name: '推送项目' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: '常用远端分支' }), {
    target: { value: 'next' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存分支' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(`/api/v1/projects/${linkedProjectId}/repository`, {
      expectedRevision: 4,
      repository: { ...target, branch: 'next' }
    })
  );
  fireEvent.click(await screen.findByRole('button', { name: '管理关联' }));
  fireEvent.click(screen.getByRole('button', { name: '取消关联' }));
  await screen.findByText('尚未关联项目仓库');
});
it('refuses to silently reopen a different repository at the saved name', async () => {
  repositoryLinkApi({ identity: 'replacement' });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} project={{ id: linkedProjectId }} />);
  await screen.findByText('关联仓库的身份已变化，请重新选择并确认关联。');
  expect(screen.queryByText('已关联此项目')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});
it('keeps unavailable saved connections explicit rather than selecting another account', async () => {
  repositoryLinkApi({ active: false });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} project={{ id: linkedProjectId }} />);
  await screen.findByText('关联的仓库账号不可用，请重新授权或选择其他账号。');
  expect(apiGet).not.toHaveBeenCalledWith('/api/v1/repositories/entry', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '取消项目仓库关联' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(`/api/v1/projects/${linkedProjectId}/repository`, {
      expectedRevision: 4,
      repository: null
    })
  );
});
it('does not let a delayed automatic restore replace a manual repository selection', async () => {
  repositoryLinkApi();
  const original = vi.mocked(apiGet).getMockImplementation()!;
  let resolveEntry!: (result: unknown) => void;
  const pending = new Promise((resolve) => {
    resolveEntry = resolve;
  });
  vi.mocked(apiGet).mockImplementation((path, options) =>
    path === '/api/v1/repositories/entry' ? pending : original(path, options)
  );
  show(<RepositoryBrowserDialog open onClose={vi.fn()} project={{ id: linkedProjectId }} />);
  fireEvent.click(await screen.findByText('owner/app'));
  await screen.findByRole('button', { name: '管理关联' });
  resolveEntry({ repository: { ...repo, externalId: 'replacement', description: '迟到的仓库' } });
  await waitFor(() => expect(screen.queryByText('迟到的仓库')).toBeNull());
  expect(screen.queryByText('关联仓库的身份已变化，请重新选择并确认关联。')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('retries an unavailable provider catalog without submitting authorization automatically', async () => {
  vi.mocked(apiGet)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ providers: [] });
  show(<ConnectServiceForm initialProvider="unregistered" onConnected={vi.fn()} />, false);
  await screen.findByText('无法读取可连接的服务。');
  expect(screen.queryByLabelText('访问令牌')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('此应用当前没有可用的连接入口。');
  expect(apiCommand).not.toHaveBeenCalled();
});

it('retains earlier repository pages when loading more fails and retries the same page', async () => {
  let attempt = 0;
  vi.mocked(apiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/connections') return { connections: [connection] };
    if (path === '/api/v1/repositories') {
      if (Number(options?.query?.page) === 1) return { repositories: [repo], hasMore: true };
      if (++attempt === 1) throw Error('网络中断');
      return {
        repositories: [{ ...repo, externalId: '13', fullName: 'owner/other' }],
        hasMore: false
      };
    }
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  await screen.findByText('owner/app');
  fireEvent.click(screen.getByRole('button', { name: '加载更多仓库' }));
  await screen.findByText('网络中断');
  expect(screen.getByText('owner/app')).toBeTruthy();
  expect(screen.getByRole('button', { name: '加载更多仓库' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('owner/other');
  expect(screen.getByText('owner/app')).toBeTruthy();
  expect(
    vi
      .mocked(apiGet)
      .mock.calls.filter(([path]) => path === '/api/v1/repositories')
      .map(([, options]) => options?.query?.page)
  ).toEqual([1, 2, 2]);
});

it('selects the newly authorized account instead of returning to the old account', async () => {
  let added = false,
    phase = 'idle';
  const second = {
    ...connection,
    connectionId: '019a15af-3605-7403-91ec-ffc8191cc668',
    accountLabel: 'GitHub · second'
  };
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.mocked(apiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/connections')
      return { connections: added ? [connection, second] : [connection] };
    if (path === '/api/v1/connectors')
      return { connectors: [{ connectorId: 'github', title: 'GitHub' }] };
    if (path.endsWith('/authorization')) return { available: true, phase };
    if (path === '/api/v1/repositories')
      return {
        repositories: [
          {
            ...repo,
            fullName:
              options?.query?.connectionId === second.connectionId ? 'second/app' : 'owner/app'
          }
        ],
        hasMore: false
      };
    throw Error('unexpected request');
  });
  vi.mocked(apiCommand).mockImplementation(async (_path, body) => {
    if ((body as { action: string }).action === 'start') {
      phase = 'ready';
      return { authorizeUrl: 'https://github.com/login/oauth/authorize?state=fixture' };
    }
    phase = 'connected';
    added = true;
    return { connection: second };
  });
  show(<RepositoryBrowserDialog open onClose={vi.fn()} />);
  await screen.findByText('owner/app');
  fireEvent.click(screen.getByRole('button', { name: '连接账号' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接 GitHub' }));
  await screen.findByText('second/app');
  expect(screen.queryByText('owner/app')).toBeNull();
});

it('requires a registered application before presenting credential entry', async () => {
  vi.mocked(apiGet).mockResolvedValue({ providers: [] });
  show(<ConnectServiceForm initialProvider="http-request" onConnected={vi.fn()} />, false);
  await screen.findByText('此应用当前没有可用的连接入口。');
  expect(screen.queryByLabelText('访问令牌')).toBeNull();
  expect(screen.queryByLabelText('服务地址')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('opens the account selected by the plugin even when another provider is listed first', async () => {
  const gitee = {
    ...connection,
    connectorId: 'gitee',
    connectionId: '019a15af-3605-7403-91ec-ffc8191cc668',
    accountLabel: 'Gitee · owner'
  };
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/connections') return { connections: [connection, gitee] };
    if (path === '/api/v1/repositories') return { repositories: [repo], hasMore: false };
    throw Error('unexpected request');
  });
  show(<RepositoryBrowserDialog open initialConnectionId={gitee.connectionId} onClose={vi.fn()} />);
  await screen.findByText('owner/app');
  const queries = vi.mocked(apiGet).mock.calls.filter(([path]) => path === '/api/v1/repositories');
  expect(queries.map(([, options]) => options?.query?.connectionId)).toEqual([gitee.connectionId]);
  expect(queries[0]?.[1]?.query?.provider).toBe('gitee');
});
