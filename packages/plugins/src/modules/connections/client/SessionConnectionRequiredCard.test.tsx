import { useState } from 'react';
import { ConfigProvider } from 'antd';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ConnectionInteractionView, ConnectionInteractionResponse } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { SessionConnectionRequiredCard } from './SessionConnectionRequiredCard';

const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  cancel: vi.fn(),
  continue: vi.fn(),
  get: vi.fn(),
  command: vi.fn()
}));
vi.mock('@keeco/shared/api/client', () => ({ apiGet: mocks.get, apiCommand: mocks.command }));
vi.mock('./connectionAttempt', () => ({
  beginConnectionAttempt: mocks.begin,
  viewConnectionAttempt: vi.fn(),
  continueConnectionAttempt: mocks.continue,
  cancelConnectionAttempt: mocks.cancel,
  listConnections: vi.fn(),
  listConnectionProviders: vi.fn(),
  disconnectConnection: vi.fn(),
  updateConnectionOperations: vi.fn()
}));
const request: ConnectionInteractionView = {
  id: 'request',
  runId: 'child-run',
  callId: 'tool:read',
  requestDigest: 'sha256:' + 'a'.repeat(64),
  revision: 1,
  status: 'pending',
  selection: null,
  ready: false,
  expiresAt: '2030-01-01T00:00:00Z',
  requirement: {
    providerId: 'github',
    providerTitle: 'GitHub',
    connectorId: 'github',
    operationId: 'issue.create',
    operationTitle: '创建议题',
    operationVersion: '1.0.0',
    requestedScopes: ['repo'],
    reason: 'choose',
    candidates: [
      { kind: 'local', connectionId: 'work', label: '工作账号' },
      { kind: 'local', connectionId: 'personal', label: '个人账号' }
    ]
  }
};
function Card({
  value = request,
  respond
}: {
  value?: ConnectionInteractionView;
  respond: (response: ConnectionInteractionResponse) => Promise<void>;
}) {
  const [selected, select] = useState<string>();
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <SessionConnectionRequiredCard
        request={value}
        selectedConnectionId={selected}
        selectedConnected={connected}
        onSelect={(id, fresh) => {
          select(id);
          setConnected(!!fresh);
        }}
        busy={busy}
        error={error}
        onRespond={async (answer) => {
          setBusy(true);
          setError(undefined);
          try {
            await respond(answer);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
    </ConfigProvider>
  );
}
beforeEach(() => {
  mocks.get.mockReset();
  mocks.command.mockReset();
  mocks.cancel.mockReset().mockResolvedValue({ canceled: true });
  mocks.continue.mockReset();
  mocks.begin.mockReset().mockResolvedValue({
    attemptId: 'attempt-1',
    providerId: 'github',
    appId: null,
    authMethod: 'secret-input',
    requestedScopes: ['repo'],
    connectionId: null,
    status: 'pending',
    step: { kind: 'secret-form', fields: [{ name: 'token', label: '访问令牌', secret: true }] },
    failureCode: null,
    expiresAt: null,
    returnTo: 'session'
  });
});
it('uses the plugin web flow and submits the new GitHub connection to the original request once', async ({
  onTestFinished
}) => {
  const respond = vi.fn();
  const replace = vi.fn();
  const open = vi
    .spyOn(window, 'open')
    .mockReturnValue({ location: { replace }, close: vi.fn() } as unknown as Window);
  onTestFinished(() => open.mockRestore());
  const path = '/api/v1/connectors/github/authorization';
  const grant = {
    attemptId: 'consent',
    authorizeUrl: 'https://github.com/login/oauth/authorize?state=fixture'
  };
  let phase = 'idle';
  mocks.get.mockImplementation(async () => ({
    available: true,
    mode: 'github-app',
    phase,
    ...(phase !== 'idle' && grant)
  }));
  mocks.command.mockImplementation(async (_, { action }) => {
    if (action === 'start') {
      phase = 'pending';
      return grant;
    }
    if (action === 'complete')
      return { connection: { connectorId: 'github', connectionId: 'linked' } };
    throw Error('Unexpected authorization command');
  });
  render(
    <Card
      respond={respond}
      value={{
        ...request,
        requirement: {
          ...request.requirement,
          operationId: 'repositories',
          operationTitle: '查看仓库列表',
          requestedScopes: [],
          reason: 'none',
          candidates: []
        }
      }}
    />,
    { reactStrictMode: true }
  );
  fireEvent.click(screen.getByRole('button', { name: '连接并继续' }));
  expect(open).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank');
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('等待 GitHub 授权', {}, { timeout: 4000 });
  expect(dialog.getByText('初次连接仅启用仓库和分支读取。')).toBeTruthy();
  expect(dialog.queryByRole('textbox')).toBeNull();
  expect(mocks.begin).not.toHaveBeenCalled();
  expect(replace).toHaveBeenCalledExactlyOnceWith(grant.authorizeUrl);
  expect(respond).not.toHaveBeenCalled();
  phase = 'ready';
  fireEvent.focus(window);
  await waitFor(() =>
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      kind: 'selected',
      selection: { kind: 'local', connectionId: 'linked' }
    })
  );
  expect(mocks.command.mock.calls).toEqual([
    [path, { action: 'start' }],
    [path, { action: 'complete', attemptId: 'consent' }]
  ]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps provider app registration out of the session when a scoped authorization is unavailable', async () => {
  mocks.begin.mockRejectedValue(new ApiError(409, '需要应用', { error: { code: 'app_missing' } }));
  render(
    <Card
      respond={vi.fn()}
      value={{
        ...request,
        requirement: {
          ...request.requirement,
          connectorId: 'github-repository',
          reason: 'none',
          candidates: []
        }
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '连接并继续' }));
  expect((await screen.findByRole('alert')).textContent).toContain('授权服务尚未配置可用应用');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(mocks.get).not.toHaveBeenCalled();
});

it.each(['gitee', 'gitee-repository'])(
  'keeps the selected Gitee account on %s reauthorization and lets the user cancel',
  async (connectorId) => {
    const respond = vi.fn();
    mocks.get.mockResolvedValue({ available: true, phase: 'idle', mode: 'gitee-selection' });
    render(
      <Card
        respond={respond}
        value={{
          ...request,
          status: 'selected',
          selection: { kind: 'local', connectionId: 'work' },
          requirement: {
            ...request.requirement,
            providerId: 'gitee',
            providerTitle: 'Gitee',
            connectorId,
            operationId: 'branches',
            operationTitle: '查看分支',
            requestedScopes: [],
            reason: 'reauth',
            candidates: [
              { kind: 'local', connectionId: 'work', label: '工作账号', serviceAuthorization: true }
            ]
          }
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('button', { name: '重新授权 Gitee' });
    expect(dialog.getByText('沿用此连接已授权的操作。')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  }
);

it('directs an existing account to operation permissions without repeating web consent', async () => {
  const respond = vi.fn();
  render(
    <Card
      respond={respond}
      value={{
        ...request,
        requirement: {
          ...request.requirement,
          operationId: 'tags',
          operationTitle: '查看标签',
          requestedScopes: [],
          reason: 'scope',
          candidates: [
            { kind: 'local', connectionId: 'work', label: '工作账号', serviceAuthorization: true }
          ]
        }
      }}
    />
  );
  expect(screen.getByText(/管理权限.*查看标签/)).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '工作账号' }));
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  await act(async () => {});
  expect(respond).toHaveBeenCalledWith({
    kind: 'selected',
    selection: { kind: 'local', connectionId: 'work' }
  });
  expect(mocks.get).not.toHaveBeenCalled();
});

it('preserves the explicit connection choice after a failed answer and retries without new authorization', async () => {
  const respond = vi.fn().mockRejectedValueOnce(new Error('提交失败')).mockResolvedValue(undefined);
  render(<Card respond={respond} />);
  expect((screen.getByRole('button', { name: '使用此连接' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('radio', { name: '个人账号' }));
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  expect((await screen.findByRole('alert')).textContent).toContain('提交失败');
  expect((screen.getByRole('radio', { name: '个人账号' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  await act(async () => {});
  expect(respond.mock.calls).toEqual([
    [{ kind: 'selected', selection: { kind: 'local', connectionId: 'personal' } }],
    [{ kind: 'selected', selection: { kind: 'local', connectionId: 'personal' } }]
  ]);
  expect(mocks.begin).not.toHaveBeenCalled();
});

it('shows and requests authentication scopes without rewriting the tool scope or existing choice', async () => {
  const respond = vi.fn();
  const value = {
    ...request,
    requirement: {
      ...request.requirement,
      authorizationScopes: ['offline_access', 'repo'],
      scopeTitles: { repo: '读取仓库', offline_access: '离线访问（刷新令牌）' },
      reason: 'reauth' as const
    }
  };
  render(<Card respond={respond} value={value} />);
  expect(
    within(screen.getByRole('list'))
      .getAllByRole('listitem')
      .map((item) => item.textContent)
  ).toEqual(['离线访问（刷新令牌）', '读取仓库']);
  fireEvent.click(screen.getByRole('radio', { name: '个人账号' }));
  fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
  expect(await screen.findByLabelText('访问令牌')).toBeTruthy();
  expect(mocks.begin).toHaveBeenCalledWith({
    providerId: 'github',
    connectionId: 'personal',
    requestedScopes: ['offline_access', 'repo'],
    returnTo: { kind: 'session' }
  });
  expect(value.requirement.requestedScopes).toEqual(['repo']);
  expect(respond).not.toHaveBeenCalled();
});
it('reauthorizes the already selected connection without replacing or resubmitting its decision', async () => {
  const respond = vi.fn();
  render(
    <Card
      respond={respond}
      value={{
        ...request,
        status: 'selected',
        revision: 2,
        selection: { kind: 'local', connectionId: 'personal' },
        requirement: { ...request.requirement, reason: 'scope' }
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '补充授权' }));
  expect(await screen.findByLabelText('访问令牌')).toBeTruthy();
  expect(mocks.begin).toHaveBeenCalledWith({
    providerId: 'github',
    connectionId: 'personal',
    requestedScopes: ['repo'],
    returnTo: { kind: 'session' }
  });
  expect(screen.queryByRole('radio')).toBeNull();
  expect(respond).not.toHaveBeenCalled();
});
function completedConnection(connectionId: string) {
  return {
    completed: true,
    connection: {
      connectionId,
      providerId: 'github',
      appId: null,
      externalAccountId: null,
      authMethod: 'secret-input',
      grantedScopes: ['repo'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    }
  };
}
it('requests only the selected account’s scope alternative and clears a withdrawn choice', async () => {
  const respond = vi.fn();
  const personal = { kind: 'local' as const, connectionId: 'personal', label: '个人账号' };
  const value: ConnectionInteractionView = {
    ...request,
    requirement: {
      ...request.requirement,
      authorizationScopes: ['offline_access'],
      scopeTitles: { profile: '个人资料' },
      candidates: [
        {
          kind: 'local',
          connectionId: 'work',
          label: '工作账号',
          authorization: { reason: 'scope', requestedScopes: ['profile'] }
        },
        personal
      ]
    }
  };
  const { rerender } = render(<Card respond={respond} value={value} />);
  fireEvent.click(screen.getByRole('radio', { name: '个人账号' }));
  expect(screen.getByRole('button', { name: '使用此连接' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '工作账号' }));
  expect(screen.getByText('个人资料')).toBeTruthy();
  rerender(
    <Card
      respond={respond}
      value={{
        ...value,
        requirement: { ...value.requirement, candidates: [personal] }
      }}
    />
  );
  expect(screen.queryByText('刚刚连接的账号')).toBeNull();
  expect((screen.getByRole('button', { name: '使用此连接' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  rerender(<Card respond={respond} value={value} />);
  fireEvent.click(screen.getByRole('radio', { name: '工作账号' }));
  fireEvent.click(screen.getByRole('button', { name: '补充授权' }));
  expect(await screen.findByLabelText('访问令牌')).toBeTruthy();
  expect(mocks.begin).toHaveBeenCalledExactlyOnceWith({
    providerId: 'github',
    connectionId: 'work',
    requestedScopes: ['offline_access', 'profile'],
    returnTo: { kind: 'session' }
  });
  expect(respond).not.toHaveBeenCalled();
});
it('reauthorizes a pending run pin without offering a switch and answers only for the pinned account', async () => {
  const respond = vi.fn();
  const value: ConnectionInteractionView = {
    ...request,
    pinnedConnectionId: 'work',
    requirement: {
      ...request.requirement,
      reason: 'reauth',
      candidates: [request.requirement.candidates[0]!]
    }
  };
  const { rerender } = render(<Card respond={respond} />);
  fireEvent.click(screen.getByRole('radio', { name: '个人账号' }));
  rerender(<Card respond={respond} value={value} />);
  expect(screen.getByText('工作账号')).toBeTruthy();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('button', { name: '连接其他账号' })).toBeNull();
  expect(screen.getByRole('button', { name: '取消本次调用' })).toBeTruthy();
  for (const id of ['personal', 'work']) {
    mocks.continue.mockResolvedValueOnce(completedConnection(id));
    fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
    fireEvent.change(await screen.findByLabelText('访问令牌'), {
      target: { value: 'isolated-token' }
    });
    expect(mocks.begin).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'work' }));
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    if (id === 'personal') expect(respond).not.toHaveBeenCalled();
  }
  expect(respond).toHaveBeenCalledExactlyOnceWith({
    kind: 'selected',
    selection: { kind: 'local', connectionId: 'work' }
  });
});
it('keeps a newly connected choice available if its request answer fails', async () => {
  const respond = vi.fn().mockRejectedValue(new Error('答复未送达'));
  mocks.continue.mockResolvedValue(completedConnection('new-connection'));
  render(
    <Card
      respond={respond}
      value={{
        ...request,
        requirement: { ...request.requirement, reason: 'none', candidates: [] }
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '连接并继续' }));
  fireEvent.change(await screen.findByLabelText('访问令牌'), {
    target: { value: 'isolated-token' }
  });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  expect((await screen.findByRole('alert')).textContent).toContain('答复未送达');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  await act(async () => {});
  expect(respond).toHaveBeenLastCalledWith({
    kind: 'selected',
    selection: { kind: 'local', connectionId: 'new-connection' }
  });
  expect(mocks.begin).toHaveBeenCalledTimes(1);
});

it('shows provider scope titles while submitting the original scope identifiers for authorization', async () => {
  render(
    <Card
      respond={vi.fn()}
      value={{
        ...request,
        requirement: {
          ...request.requirement,
          reason: 'none',
          candidates: [],
          scopeTitles: { repo: '访问仓库' }
        }
      }}
    />
  );
  expect(within(screen.getByRole('list')).getByText('访问仓库')).toBeTruthy();
  expect(screen.queryByText('repo')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '连接并继续' }));
  await waitFor(() =>
    expect(mocks.begin).toHaveBeenCalledWith(expect.objectContaining({ requestedScopes: ['repo'] }))
  );
});

it.each(['2000-01-01T00:00:00Z', 'invalid'])(
  'does not offer reauthorization with an expired or invalid deadline (%s)',
  (expiresAt) => {
    render(
      <Card
        value={{
          ...request,
          status: 'selected',
          expiresAt,
          selection: { kind: 'local', connectionId: 'work' }
        }}
        respond={vi.fn()}
      />
    );
    expect(screen.getByRole('status').textContent).toBe('连接请求已过期');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(mocks.begin).not.toHaveBeenCalled();
  }
);
