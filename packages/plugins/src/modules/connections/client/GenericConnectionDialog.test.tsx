import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthAttemptView, ConnectionIndexView } from '@keeco/contracts';
import { GenericConnectionDialog } from './GenericConnectionDialog';
import { ApiError } from '@keeco/shared/api';

const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  view: vi.fn(),
  continue: vi.fn(),
  cancel: vi.fn(),
  list: vi.fn(),
  providers: vi.fn(),
  apps: vi.fn(),
  methods: vi.fn(),
  saveApp: vi.fn()
}));
vi.mock('./connectionAttempt', () => ({
  beginConnectionAttempt: mocks.begin,
  viewConnectionAttempt: mocks.view,
  continueConnectionAttempt: mocks.continue,
  cancelConnectionAttempt: mocks.cancel,
  listConnections: mocks.list,
  listConnectionProviders: mocks.providers,
  listProviderApps: mocks.apps,
  listProviderAppAuthMethods: mocks.methods,
  savePersonalProviderApp: mocks.saveApp,
  disconnectConnection: vi.fn(),
  updateConnectionOperations: vi.fn()
}));

const connection: ConnectionIndexView = {
  connectionId: 'conn-1',
  providerId: 'github',
  appId: null,
  externalAccountId: null,
  authMethod: 'device-code',
  grantedScopes: ['repo'],
  enabledOperations: [],
  status: 'active',
  credentialRevision: 1,
  expiresAt: null
};

function attemptOf(overrides: Partial<AuthAttemptView>): AuthAttemptView {
  return {
    attemptId: 'attempt-1',
    providerId: 'github',
    appId: null,
    authMethod: 'device-code',
    requestedScopes: [],
    connectionId: null,
    status: 'pending',
    step: null,
    failureCode: null,
    expiresAt: null,
    returnTo: 'settings',
    ...overrides
  };
}

/** 假计时器下排空微任务并提交由此产生的状态更新。 */
async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

const confirmAttempt = () =>
  attemptOf({
    appId: 'app-a',
    authMethod: 'client-credentials',
    requestedScopes: ['tenant:read'],
    step: {
      kind: 'confirm',
      title: '授权已选择的应用',
      description: '此应用将读取已授权企业的基本信息。'
    }
  });

it('preserves an explicitly selected auth method through begin failure and manual retry', async () => {
  mocks.begin
    .mockRejectedValueOnce(new Error('暂时不可用'))
    .mockResolvedValueOnce(confirmAttempt());
  const view = render(
    <GenericConnectionDialog
      open
      providerId="feishu"
      appId="app-a"
      authMethod="client-credentials"
      requestedScopes={['tenant:read']}
      onClose={vi.fn()}
    />
  );
  await flush();
  expect(screen.getByText('暂时不可用')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await flush();
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  for (const [input] of mocks.begin.mock.calls)
    expect(input).toMatchObject({
      providerId: 'feishu',
      appId: 'app-a',
      authMethod: 'client-credentials',
      requestedScopes: ['tenant:read']
    });
  expect(mocks.continue).not.toHaveBeenCalled();
  view.unmount();
});

it('cancels a pending attempt when the selected auth method changes and ignores its late completion', async () => {
  mocks.begin
    .mockResolvedValueOnce(confirmAttempt())
    .mockResolvedValueOnce(
      attemptOf({ attemptId: 'user-attempt', authMethod: 'device-code', step: { kind: 'waiting' } })
    );
  let complete!: (value: { completed: true; connection: ConnectionIndexView }) => void;
  mocks.continue.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    })
  );
  const onConnected = vi.fn();
  const props = {
    open: true,
    providerId: 'feishu',
    appId: 'app-a',
    requestedScopes: ['tenant:read'],
    onClose: vi.fn(),
    onConnected
  };
  const view = render(<GenericConnectionDialog {...props} authMethod="client-credentials" />);
  await flush();
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  view.rerender(<GenericConnectionDialog {...props} authMethod="device-code" />);
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  expect(mocks.begin).toHaveBeenLastCalledWith(
    expect.objectContaining({ authMethod: 'device-code' })
  );
  complete({ completed: true, connection });
  await flush();
  expect(onConnected).not.toHaveBeenCalled();
  expect(screen.queryByText('已连接')).toBeNull();
  view.unmount();
});

it('discards a late begin after removing an explicit auth method and preserves server default selection', async () => {
  let resolve!: (attempt: AuthAttemptView) => void;
  mocks.begin
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    )
    .mockResolvedValueOnce(attemptOf({ attemptId: 'default-attempt', step: { kind: 'waiting' } }));
  const props = {
    open: true,
    providerId: 'feishu',
    appId: 'app-a',
    requestedScopes: [],
    onClose: vi.fn()
  };
  const view = render(<GenericConnectionDialog {...props} authMethod="client-credentials" />);
  await flush();
  view.rerender(<GenericConnectionDialog {...props} />);
  await flush();
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  expect(mocks.begin.mock.calls[1][0]).not.toHaveProperty('authMethod');
  resolve(confirmAttempt());
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  expect(screen.queryByRole('button', { name: '确认授权' })).toBeNull();
  expect(screen.getByText('正在等待提供方响应…')).toBeTruthy();
  view.unmount();
});

it('requires explicit confirmation of the original attempt scopes and sends no asserted grants', async () => {
  mocks.begin.mockResolvedValue(confirmAttempt());
  let finish!: (value: { completed: true; connection: ConnectionIndexView }) => void;
  mocks.continue.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const onConnected = vi.fn();
  const view = render(
    <GenericConnectionDialog
      open
      providerId="github"
      appId="app-a"
      requestedScopes={['client-only-scope']}
      onClose={vi.fn()}
      onConnected={onConnected}
    />
  );
  await flush();
  expect(screen.getByText('授权已选择的应用')).toBeTruthy();
  expect(screen.getByText('此应用将读取已授权企业的基本信息。')).toBeTruthy();
  expect(screen.getByText('tenant:read')).toBeTruthy();
  expect(screen.queryByText('client-only-scope')).toBeNull();
  expect(mocks.continue).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: '确认授权' });
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(mocks.continue).toHaveBeenCalledTimes(1);
  expect(mocks.continue).toHaveBeenCalledWith('attempt-1', { kind: 'confirm' });
  expect(onConnected).not.toHaveBeenCalled();
  finish({ completed: true, connection });
  await flush();
  expect(onConnected).toHaveBeenCalledWith(connection);
  view.unmount();
});

it('retains confirmation details on failure and retries the same attempt only after another click', async () => {
  mocks.begin.mockResolvedValue(confirmAttempt());
  mocks.continue
    .mockRejectedValueOnce(new Error('授权请求失败'))
    .mockResolvedValueOnce({ completed: true, connection });
  const view = render(
    <GenericConnectionDialog open providerId="github" requestedScopes={[]} onClose={vi.fn()} />
  );
  await flush();
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  await flush();
  expect(screen.getByText('授权请求失败')).toBeTruthy();
  expect(screen.getByText('此应用将读取已授权企业的基本信息。')).toBeTruthy();
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  await flush();
  expect(mocks.continue.mock.calls).toEqual([
    ['attempt-1', { kind: 'confirm' }],
    ['attempt-1', { kind: 'confirm' }]
  ]);
  expect(screen.getByText('已连接')).toBeTruthy();
  view.unmount();
});

it('does not accept a confirm click for disclosure that changed before the next render', async () => {
  const original = confirmAttempt();
  mocks.begin.mockResolvedValue(original);
  let releasePoll!: (value: AuthAttemptView) => void;
  mocks.view.mockReturnValue(
    new Promise<AuthAttemptView>((resolve) => {
      releasePoll = resolve;
    })
  );
  const view = render(
    <GenericConnectionDialog
      open
      providerId="github"
      appId="app-a"
      requestedScopes={[]}
      onClose={vi.fn()}
    />
  );
  await flush();
  const button = screen.getByRole('button', { name: '确认授权' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  await act(async () => {
    releasePoll({
      ...original,
      requestedScopes: ['tenant:read', 'directory:read'],
      step: { kind: 'confirm', title: '确认新的范围', description: '此操作还会读取通讯录。' }
    });
    await Promise.resolve();
    fireEvent.click(button);
  });
  expect(mocks.continue).not.toHaveBeenCalled();
  expect(screen.getByText('授权信息已变化，请核对后再确认。')).toBeTruthy();
  expect(screen.getByText('此操作还会读取通讯录。')).toBeTruthy();
  mocks.continue.mockResolvedValue({ completed: true, connection });
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  await flush();
  expect(mocks.continue).toHaveBeenCalledTimes(1);
  view.unmount();
});

it.each(['closed', 'app-changed'] as const)(
  'does not report late confirmation completion after %s',
  async (boundary) => {
    mocks.begin
      .mockResolvedValueOnce(confirmAttempt())
      .mockResolvedValueOnce({ ...confirmAttempt(), attemptId: 'attempt-b', appId: 'app-b' });
    let finish!: (value: { completed: true; connection: ConnectionIndexView }) => void;
    mocks.continue.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const onConnected = vi.fn();
    const onClose = vi.fn();
    const props = { providerId: 'github', requestedScopes: [], onConnected, onClose };
    const view = render(<GenericConnectionDialog {...props} open appId="app-a" />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
    if (boundary === 'closed') fireEvent.click(screen.getByRole('button', { name: '取消' }));
    view.rerender(
      <GenericConnectionDialog
        {...props}
        open={boundary !== 'closed'}
        appId={boundary === 'app-changed' ? 'app-b' : 'app-a'}
      />
    );
    await flush();
    expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
    finish({ completed: true, connection });
    await flush();
    expect(onConnected).not.toHaveBeenCalled();
    expect(screen.queryByText('已连接')).toBeNull();
    view.unmount();
  }
);

it('reports one completion when polling and confirmation return the same completed attempt', async () => {
  mocks.begin.mockResolvedValue(confirmAttempt());
  mocks.view.mockResolvedValue(
    attemptOf({ status: 'completed', connectionId: connection.connectionId })
  );
  let finish!: (value: { completed: true; connection: ConnectionIndexView }) => void;
  mocks.continue.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const onConnected = vi.fn();
  const view = render(
    <GenericConnectionDialog
      open
      providerId="github"
      requestedScopes={[]}
      onClose={vi.fn()}
      onConnected={onConnected}
    />
  );
  await flush();
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(onConnected).toHaveBeenCalledTimes(1);
  finish({ completed: true, connection });
  await flush();
  expect(onConnected).toHaveBeenCalledTimes(1);
  view.unmount();
});

beforeEach(() => {
  mocks.methods.mockReset().mockImplementation(async (providerId, appId) => ({
    providerId,
    appId,
    connectionId: null,
    methods: [{ id: 'device-code', available: true, requiredScopes: [], reason: null }]
  }));
  vi.useFakeTimers();
  mocks.begin.mockReset();
  mocks.providers.mockReset();
  mocks.apps.mockReset();
  mocks.saveApp.mockReset();
  mocks.view.mockReset();
  mocks.continue.mockReset();
  mocks.cancel.mockReset().mockResolvedValue({ canceled: true });
  mocks.list.mockReset().mockResolvedValue({ connections: [connection] });
});
afterEach(() => {
  vi.useRealTimers();
});

it('recovers a completed authorization whose account lookup failed without starting another authorization', async () => {
  mocks.begin.mockResolvedValue(
    attemptOf({ status: 'completed', connectionId: connection.connectionId })
  );
  mocks.list
    .mockRejectedValueOnce(new Error('temporary metadata failure'))
    .mockResolvedValueOnce({ connections: [connection] });
  const onConnected = vi.fn();
  const view = render(
    <GenericConnectionDialog
      open
      providerId="github"
      requestedScopes={['repo']}
      onClose={vi.fn()}
      onConnected={onConnected}
    />
  );
  await flush();
  expect(screen.getByText('授权已完成，暂时无法读取账号。')).toBeTruthy();
  expect(onConnected).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
  await flush();
  expect(onConnected).toHaveBeenCalledExactlyOnceWith(connection);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.list).toHaveBeenCalledTimes(2);
  expect(mocks.continue).not.toHaveBeenCalled();
  view.unmount();
});

it.each([false, true])(
  'opens device verification and completes via polling (automatic=%s)',
  async (autoOpen) => {
    mocks.begin.mockResolvedValue(
      attemptOf({
        step: {
          kind: 'show-code',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://provider.example/verify',
          intervalSec: 1,
          expiresAt: '2030-01-01T00:00:00Z'
        }
      })
    );
    mocks.view.mockResolvedValueOnce(attemptOf({ status: 'completed', connectionId: 'conn-1' }));
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null);
    const onConnected = vi.fn();
    const view = render(
      <GenericConnectionDialog
        open
        onClose={vi.fn()}
        providerId="github"
        autoOpenAuthorization={autoOpen}
        providerTitle="GitHub"
        requestedScopes={['repo']}
        returnToKind="settings"
        onConnected={onConnected}
      />
    );

    await flush();
    expect(screen.getByText('ABCD-EFGH')).toBeTruthy();
    expect(mocks.begin).toHaveBeenCalledWith({
      providerId: 'github',
      requestedScopes: ['repo'],
      returnTo: { kind: 'settings' }
    });
    expect(windowOpen).toHaveBeenCalledTimes(autoOpen ? 1 : 0);
    fireEvent.click(screen.getByRole('button', { name: '打开验证页面' }));
    expect(windowOpen).toHaveBeenCalledWith(
      'https://provider.example/verify',
      '_blank',
      'noopener'
    );
    expect(mocks.cancel).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText('已连接')).toBeTruthy();
    // 完成事实来自真实列表行，不是编造的连接视图。
    expect(onConnected).toHaveBeenCalledWith(connection);
    expect(mocks.cancel).not.toHaveBeenCalled();
    windowOpen.mockRestore();
    view.unmount();
  }
);

it.each([
  [['repo'], ['offline_access', 'repo']],
  [['offline_access', 'repo'], ['repo']]
])('rebinds authentication when the scope set changes from %j to %j', async (initial, updated) => {
  mocks.begin
    .mockResolvedValueOnce(
      attemptOf({
        step: { kind: 'secret-form', fields: [{ name: 'token', label: '访问令牌', secret: true }] }
      })
    )
    .mockResolvedValueOnce(
      attemptOf({
        attemptId: 'attempt-2',
        step: { kind: 'secret-form', fields: [{ name: 'token', label: '访问令牌', secret: true }] }
      })
    );
  const props = { open: true, onClose: vi.fn(), providerId: 'github' };
  const view = render(<GenericConnectionDialog {...props} requestedScopes={initial} />);
  await flush();
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'old-scope-secret' } });
  view.rerender(<GenericConnectionDialog {...props} requestedScopes={[...initial].reverse()} />);
  await flush();
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect((screen.getByLabelText('访问令牌') as HTMLInputElement).value).toBe('old-scope-secret');
  view.rerender(<GenericConnectionDialog {...props} requestedScopes={updated} />);
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  expect(mocks.begin).toHaveBeenLastCalledWith(
    expect.objectContaining({ requestedScopes: updated })
  );
  expect((screen.getByLabelText('访问令牌') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'new-scope-secret' } });
  mocks.continue.mockResolvedValue({ completed: true, connection });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  await flush();
  expect(mocks.continue).toHaveBeenCalledWith('attempt-2', {
    kind: 'secrets',
    values: { token: 'new-scope-secret' }
  });
  view.unmount();
});

it('keeps secret-form drafts on failure and completes on the second submit', async () => {
  mocks.begin.mockResolvedValue(
    attemptOf({
      authMethod: 'secret-input',
      step: {
        kind: 'secret-form',
        fields: [{ name: 'token', label: '访问令牌', secret: true }]
      }
    })
  );
  mocks.continue
    .mockRejectedValueOnce(new Error('凭据无效'))
    .mockResolvedValueOnce({ completed: true, connection });
  const onConnected = vi.fn();
  const view = render(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
      onConnected={onConnected}
    />
  );

  await flush();
  const input = screen.getByLabelText('访问令牌');
  fireEvent.change(input, { target: { value: 'secret-token' } });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  await flush();
  expect(screen.getByText('凭据无效')).toBeTruthy();
  expect((screen.getByLabelText('访问令牌') as HTMLInputElement).value).toBe('secret-token');

  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  await flush();
  expect(screen.getByText('已连接')).toBeTruthy();
  expect(mocks.continue).toHaveBeenNthCalledWith(1, 'attempt-1', {
    kind: 'secrets',
    values: { token: 'secret-token' }
  });
  expect(onConnected).toHaveBeenCalledWith(connection);
  view.unmount();
});

it('cancels the pending attempt server-side when closed while waiting', async () => {
  mocks.begin.mockResolvedValue(attemptOf({ step: { kind: 'waiting' } }));
  const onClose = vi.fn();
  const view = render(
    <GenericConnectionDialog open onClose={onClose} providerId="github" requestedScopes={[]} />
  );
  await flush();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  // 关闭后（open=false）才触发服务端取消。
  view.rerender(
    <GenericConnectionDialog
      open={false}
      onClose={onClose}
      providerId="github"
      requestedScopes={[]}
    />
  );
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  view.unmount();
});

it('shows begin failures with a retry that starts a fresh attempt', async () => {
  mocks.begin
    .mockRejectedValueOnce(new Error('服务不可用'))
    .mockResolvedValueOnce(attemptOf({ step: { kind: 'waiting' } }));
  const view = render(
    <GenericConnectionDialog open onClose={vi.fn()} providerId="github" requestedScopes={[]} />
  );
  await flush();
  expect(screen.getByText('服务不可用')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await flush();
  expect(screen.getByText('正在等待提供方响应…')).toBeTruthy();
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  view.unmount();
});

it('retries a failed attempt by cancelling it before starting over', async () => {
  mocks.begin
    .mockResolvedValueOnce(attemptOf({ status: 'failed', failureCode: 'provider_denied' }))
    .mockResolvedValueOnce(attemptOf({ step: { kind: 'waiting' } }));
  const view = render(
    <GenericConnectionDialog open onClose={vi.fn()} providerId="github" requestedScopes={[]} />
  );
  await flush();
  expect(screen.getByText('连接未完成')).toBeTruthy();
  expect(screen.getByText('提供方拒绝了授权')).toBeTruthy();
  expect(screen.queryByText('provider_denied')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await flush();
  expect(screen.getByText('正在等待提供方响应…')).toBeTruthy();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  view.unmount();
});

it('cancels a late begin response after close without polling, then rebinds on reopen', async () => {
  let releaseBegin!: (value: AuthAttemptView) => void;
  mocks.begin
    .mockReturnValueOnce(
      new Promise<AuthAttemptView>((resolve) => {
        releaseBegin = resolve;
      })
    )
    .mockResolvedValueOnce(attemptOf({ attemptId: 'attempt-2', step: { kind: 'waiting' } }));
  const onClose = vi.fn();
  const view = render(
    <GenericConnectionDialog open onClose={onClose} providerId="github" requestedScopes={[]} />
  );
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  // begin 尚未返回时关闭：关闭本身无从取消未知 attemptId。
  view.rerender(
    <GenericConnectionDialog
      open={false}
      onClose={onClose}
      providerId="github"
      requestedScopes={[]}
    />
  );
  await flush();
  expect(mocks.cancel).not.toHaveBeenCalled();
  // 迟到的 begin 返回：用返回的真实 attemptId 取消，不落状态、不轮询。
  releaseBegin(
    attemptOf({
      attemptId: 'attempt-late',
      step: {
        kind: 'show-code',
        userCode: 'XXXX-XXXX',
        verificationUri: 'https://provider.example/verify',
        expiresAt: '2030-01-01T00:00:00Z',
        intervalSec: 1
      }
    })
  );
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-late');
  expect(mocks.view).not.toHaveBeenCalled();
  // 重开：按新代次重新发起并绑定新尝试。
  view.rerender(
    <GenericConnectionDialog open onClose={onClose} providerId="github" requestedScopes={[]} />
  );
  await flush();
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  expect(screen.getByText('正在等待提供方响应…')).toBeTruthy();
  view.unmount();
});

it('cancels the first begin when the app is switched mid-flight and binds only the new one', async () => {
  let releaseFirst!: (value: AuthAttemptView) => void;
  mocks.begin
    .mockReturnValueOnce(
      new Promise<AuthAttemptView>((resolve) => {
        releaseFirst = resolve;
      })
    )
    .mockResolvedValueOnce(
      attemptOf({ attemptId: 'attempt-b', appId: 'app-b', step: { kind: 'waiting' } })
    );
  const view = render(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
      appId="app-a"
    />
  );
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  // 第一份 begin 在途时切换应用：按新绑定立即重新发起。
  view.rerender(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
      appId="app-b"
    />
  );
  await flush();
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  expect(mocks.begin).toHaveBeenLastCalledWith({
    providerId: 'github',
    requestedScopes: [],
    appId: 'app-b'
  });
  // 迟到的第一份 begin：取消，不轮询、不覆盖新绑定的状态。
  releaseFirst(
    attemptOf({
      attemptId: 'attempt-a',
      appId: 'app-a',
      step: {
        kind: 'show-code',
        userCode: 'YYYY-YYYY',
        verificationUri: 'https://provider.example/verify',
        expiresAt: '2030-01-01T00:00:00Z',
        intervalSec: 1
      }
    })
  );
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-a');
  expect(mocks.view).not.toHaveBeenCalled();
  expect(screen.getByText('正在等待提供方响应…')).toBeTruthy();
  view.unmount();
});

it('ignores a late completed continue after close without reporting onConnected', async () => {
  mocks.begin.mockResolvedValue(
    attemptOf({
      authMethod: 'secret-input',
      step: {
        kind: 'secret-form',
        fields: [{ name: 'token', label: '访问令牌', secret: true }]
      }
    })
  );
  let releaseContinue!: (value: { completed: true; connection: ConnectionIndexView }) => void;
  mocks.continue.mockReturnValueOnce(
    new Promise<{ completed: true; connection: ConnectionIndexView }>((resolve) => {
      releaseContinue = resolve;
    })
  );
  const onConnected = vi.fn();
  const view = render(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
      onConnected={onConnected}
    />
  );
  await flush();
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'secret-token' } });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  // continue 在途时关闭：已知尝试立即取消。
  view.rerender(
    <GenericConnectionDialog
      open={false}
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
      onConnected={onConnected}
    />
  );
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  // 服务端事实上完成了授权，但该响应已迟到：不上报、不渲染完成态。
  releaseContinue({ completed: true, connection });
  await flush();
  expect(onConnected).not.toHaveBeenCalled();
  view.unmount();
});

it('recovers a missing application through the shared selector and retries with its real appId', async () => {
  vi.useRealTimers();
  mocks.providers.mockResolvedValue({
    providers: [
      {
        providerId: 'github',
        title: 'GitHub',
        manifest: { id: 'github', title: 'GitHub', authorizationScopes: ['offline_access'] },
        connectors: [],
        personalAppClientTypes: ['public'],
        authMethods: [{ id: 'secret-input', available: true }]
      }
    ]
  });
  mocks.methods.mockResolvedValue({
    providerId: 'github',
    appId: 'own-app',
    connectionId: null,
    methods: [
      { id: 'client-credentials', available: true, requiredScopes: ['tenant:read'], reason: null }
    ]
  });
  mocks.apps.mockResolvedValue({
    apps: [
      {
        appId: 'own-app',
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'My registered app',
        status: 'active',
        redirectUris: []
      }
    ]
  });
  mocks.begin
    .mockRejectedValueOnce(
      new ApiError(409, '应用需要选择', { error: { code: 'app_choice_required' } })
    )
    .mockResolvedValue(
      attemptOf({
        step: { kind: 'secret-form', fields: [{ name: 'token', label: '访问令牌', secret: true }] }
      })
    );
  render(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={['offline_access', 'repo']}
      returnToKind="session"
    />
  );
  expect(await screen.findByRole('radio', { name: /My registered app/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  const proceed = await screen.findByRole('button', { name: '继续授权' });
  expect(screen.getByText('tenant:read')).toBeTruthy();
  expect(screen.getByText('repo')).toBeTruthy();
  expect(screen.queryByText(/offline_access/)).toBeNull();
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  fireEvent.click(proceed);
  expect(await screen.findByLabelText('访问令牌')).toBeTruthy();
  expect(mocks.begin).toHaveBeenLastCalledWith({
    providerId: 'github',
    requestedScopes: ['tenant:read', 'repo'],
    appId: 'own-app',
    authMethod: 'client-credentials',
    returnTo: { kind: 'session' }
  });
});

it('does not offer changing the application of an existing connection when reauthorization fails', async () => {
  const register = vi.fn();
  vi.useRealTimers();
  mocks.begin.mockRejectedValue(
    new ApiError(409, '原应用已失效', { error: { code: 'app_missing' } })
  );
  render(
    <GenericConnectionDialog
      open
      onClose={vi.fn()}
      providerId="github"
      connectionId="existing"
      onAppMissing={register}
      requestedScopes={['repo']}
    />
  );
  expect((await screen.findByRole('alert')).textContent).toContain('原应用已失效');
  expect(register).not.toHaveBeenCalled();
  expect(mocks.apps).not.toHaveBeenCalled();
  expect(mocks.providers).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('客户端 ID')).toBeNull();
});

it('keeps directory failure retryable and discards a directory read after closing', async () => {
  vi.useRealTimers();
  mocks.begin.mockRejectedValue(new ApiError(409, '需要应用', { error: { code: 'app_missing' } }));
  mocks.providers.mockResolvedValue({
    providers: [
      { providerId: 'github', title: 'GitHub', personalAppClientTypes: ['public'], authMethods: [] }
    ]
  });
  let resolveApps!: (value: unknown) => void;
  mocks.apps.mockRejectedValueOnce(new Error('目录不可用')).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveApps = resolve;
      })
  );
  const { rerender } = render(
    <GenericConnectionDialog open onClose={vi.fn()} providerId="github" requestedScopes={[]} />
  );
  expect((await screen.findByRole('alert')).textContent).toContain('目录不可用');
  expect(screen.queryByLabelText('客户端 ID')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await act(async () => {});
  rerender(
    <GenericConnectionDialog
      open={false}
      onClose={vi.fn()}
      providerId="github"
      requestedScopes={[]}
    />
  );
  await act(async () => {
    resolveApps({ apps: [] });
  });
  expect(screen.queryByLabelText('客户端 ID')).toBeNull();
  expect(mocks.begin).toHaveBeenCalledTimes(1);
});

it('embeds one authorization form, retains a protocol-switch draft, and clears it on close', async () => {
  vi.useRealTimers();
  let counter = 0;
  mocks.begin.mockImplementation(async () =>
    attemptOf({
      attemptId: `draft-${++counter}`,
      authMethod: 'secret-input',
      step: {
        kind: 'secret-form',
        fields: [
          { name: 'audience', label: '服务地址', secret: false },
          { name: 'token', label: '访问令牌', secret: true }
        ]
      }
    })
  );
  mocks.continue.mockRejectedValue(new Error('保存暂不可用'));
  const close = vi.fn();
  const props = {
    contentOnly: true,
    onClose: close,
    providerId: 'http-request',
    requestedScopes: []
  };
  const view = render(<GenericConnectionDialog {...props} open />);
  fireEvent.change(await screen.findByLabelText('服务地址'), {
    target: { value: 'https://example.com' }
  });
  fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'draft-secret' } });
  expect(screen.queryByRole('dialog')).toBeNull();
  view.rerender(<GenericConnectionDialog {...props} open={false} preserveDraftOnClose />);
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('draft-1');
  view.rerender(<GenericConnectionDialog {...props} open />);
  expect(((await screen.findByLabelText('访问令牌')) as HTMLInputElement).value).toBe(
    'draft-secret'
  );
  fireEvent.submit(screen.getByLabelText('访问令牌').closest('form')!);
  await screen.findByText('保存暂不可用');
  expect(mocks.continue).toHaveBeenCalledWith('draft-2', {
    kind: 'secrets',
    values: { audience: 'https://example.com', token: 'draft-secret' }
  });
  expect((screen.getByLabelText('访问令牌') as HTMLInputElement).value).toBe('draft-secret');
  view.rerender(<GenericConnectionDialog {...props} open={false} />);
  await flush();
  view.rerender(<GenericConnectionDialog {...props} open />);
  expect(((await screen.findByLabelText('访问令牌')) as HTMLInputElement).value).toBe('');
});

it.each(['app_missing', 'app_choice_required', 'app_secret_required', 'auth_method_unavailable'])(
  'keeps product authorization out of developer setup when %s',
  async (code) => {
    vi.useRealTimers();
    mocks.begin.mockRejectedValue(new ApiError(409, 'developer setup', { error: { code } }));
    render(
      <GenericConnectionDialog
        open
        onClose={vi.fn()}
        providerId="feishu"
        authMethod="oauth-pkce"
        requestedScopes={[]}
        allowAppSetup={false}
        autoOpenAuthorization
      />
    );
    expect((await screen.findByRole('alert')).textContent).toContain('授权服务尚未配置可用应用');
    expect(mocks.apps).not.toHaveBeenCalled();
    expect(mocks.providers).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await flush();
    expect(mocks.begin).toHaveBeenCalledTimes(2);
  }
);

it('opens the configured provider authorization once, preserves manual reopening and cancels on close', async () => {
  const url = 'https://accounts.feishu.cn/isolated-test-authorization';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const pending = attemptOf({
    providerId: 'feishu',
    authMethod: 'oauth-pkce',
    step: { kind: 'open-url', url }
  });
  mocks.begin.mockResolvedValue(pending);
  mocks.view.mockResolvedValue(pending);
  mocks.cancel.mockResolvedValue({ cancelled: true });
  const props = {
    open: true,
    onClose: vi.fn(),
    providerId: 'feishu',
    authMethod: 'oauth-pkce' as const,
    requestedScopes: [],
    allowAppSetup: false,
    autoOpenAuthorization: true
  };
  const view = render(<GenericConnectionDialog {...props} />);
  await flush();
  expect(mocks.begin).toHaveBeenCalledWith({
    providerId: 'feishu',
    authMethod: 'oauth-pkce',
    requestedScopes: []
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(open).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '打开授权页面' }));
  expect(open).toHaveBeenCalledTimes(2);
  view.rerender(<GenericConnectionDialog {...props} open={false} />);
  await flush();
  expect(mocks.cancel).toHaveBeenCalledWith('attempt-1');
  open.mockRestore();
});

it('can hand a new account to provider-hosted registration without showing a credential form', async () => {
  vi.useRealTimers();
  const register = vi.fn();
  mocks.begin.mockRejectedValue(new ApiError(409, '需要应用', { error: { code: 'app_missing' } }));
  render(
    <GenericConnectionDialog
      open
      providerId="feishu"
      authMethod="device-code"
      requestedScopes={[]}
      allowAppSetup={false}
      onAppMissing={register}
      onClose={vi.fn()}
    />
  );
  await waitFor(() => expect(register).toHaveBeenCalledTimes(1));
  expect(mocks.apps).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('pauses pending attempt polling while hidden and stops on permanent 404', async () => {
  const pending = attemptOf({
    step: { kind: 'open-url', url: 'https://provider.example/authorize' }
  });
  mocks.begin.mockResolvedValue(pending);
  mocks.view.mockRejectedValue(
    new ApiError(404, 'Attempt expired', { error: { code: 'not_found' } })
  );
  const view = render(
    <GenericConnectionDialog
      open
      providerId="feishu"
      authMethod="oauth-pkce"
      requestedScopes={[]}
      allowAppSetup={false}
      onClose={vi.fn()}
    />
  );
  await flush();

  try {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.view).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(mocks.view).toHaveBeenCalledTimes(1);

    // Permanent 404 stops further polling instead of retrying every 3s forever.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(mocks.view).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    view.unmount();
  }
});
