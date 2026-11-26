import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RepositoryAuthorization } from './RepositoryAuthorization';
const state = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: state.get, apiCommand: state.command }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(cleanup);
it('offers a personal access token fallback when web authorization is unavailable', async () => {
  state.get.mockResolvedValue({ available: false, phase: 'idle' });
  render(<RepositoryAuthorization provider="github" onConnected={vi.fn()} />);
  await screen.findByText('此服务的网页授权尚未启用。');
  expect(screen.queryByRole('button', { name: '连接 GitHub' })).toBeNull();
  // 网页授权不可用时提供令牌降级通道（密码框，不暴露为明文 textbox）。
  expect(await screen.findByLabelText('GitHub 个人访问令牌')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  state.get.mockResolvedValue({
    title: 'GitHub',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    permissionSummary: 'Read repositories',
    available: true,
    phase: 'idle'
  });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('button', { name: '连接 GitHub' })).toBeTruthy();
  expect(screen.queryByLabelText('GitHub 个人访问令牌')).toBeNull();
  expect(state.command).not.toHaveBeenCalled();
});
it('connects with a pasted access token when web authorization is unavailable', async () => {
  state.get.mockResolvedValue({ available: false, phase: 'idle' });
  const onConnected = vi.fn();
  const connection = {
    kind: 'service' as const,
    connectionId: 'conn-token',
    connectorId: 'github',
    visibility: 'personal' as const,
    accountLabel: 'GitHub · octocat',
    grantedOperations: ['repositories', 'repository', 'branches'],
    status: 'active' as const,
    connectedAt: '2026-11-23T00:00:00.000Z',
    expiresAt: null,
    ownerAccountId: 'acct:test'
  };
  state.command.mockResolvedValue({ connection });
  render(<RepositoryAuthorization provider="github" onConnected={onConnected} />);
  const input = await screen.findByLabelText('GitHub 个人访问令牌');
  fireEvent.change(input, { target: { value: 'ghp_validtoken1234' } });
  fireEvent.submit(input.closest('form')!);
  await waitFor(() =>
    expect(state.command).toHaveBeenCalledWith('/api/v1/connections', {
      connectorId: 'github',
      visibility: 'personal',
      account: {
        accessToken: 'ghp_validtoken1234',
        operations: ['repositories', 'repository', 'branches']
      }
    })
  );
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
  expect((input as HTMLInputElement).value).toBe('');
});
it('updates the token of the selected connection when reauthorizing', async () => {
  state.get.mockResolvedValue({ available: false, phase: 'idle' });
  const onConnected = vi.fn();
  const connection = { connectionId: 'existing-connection', connectorId: 'github' };
  state.command.mockResolvedValue({ connection });
  render(
    <RepositoryAuthorization
      provider="github"
      connectionId={connection.connectionId}
      onConnected={onConnected}
    />
  );
  const input = await screen.findByLabelText('GitHub 个人访问令牌');
  fireEvent.change(input, { target: { value: 'fixture-token' } });
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
  expect(state.command).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/connections/existing-connection/credential',
    { accessToken: 'fixture-token' }
  );
});
it('lets users switch to a token when web authorization is available and switch back', async () => {
  state.get.mockResolvedValue({ available: true, phase: 'idle' });
  render(<RepositoryAuthorization provider="github" onConnected={vi.fn()} />);
  // 网页授权可用时默认只显示 OAuth 按钮，不显示令牌框。
  await screen.findByRole('button', { name: '连接 GitHub' });
  expect(screen.queryByLabelText('GitHub 个人访问令牌')).toBeNull();
  // 主动切换到令牌方式：出现令牌框，OAuth 按钮隐去。
  fireEvent.click(screen.getByRole('button', { name: '改用个人访问令牌' }));
  expect(await screen.findByLabelText('GitHub 个人访问令牌')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '连接 GitHub' })).toBeNull();
  // 返回网页授权：令牌框消失，OAuth 按钮恢复。
  fireEvent.click(screen.getByRole('button', { name: '返回网页授权' }));
  expect(await screen.findByRole('button', { name: '连接 GitHub' })).toBeTruthy();
  expect(screen.queryByLabelText('GitHub 个人访问令牌')).toBeNull();
});
it('opens only the official consent URL, cancels the pending flow and allows another attempt', async () => {
  let phase = 'idle';
  const authorizeUrl = 'https://gitee.com/oauth/authorize?state=fixture';
  state.get.mockImplementation(async () => ({
    title: 'Gitee',
    authorizationEndpoint: 'https://gitee.com/oauth/authorize',
    permissionSummary: 'Read repositories',
    available: true,
    phase,
    authorizeUrl
  }));
  state.command.mockImplementation(async (_path, body) => {
    phase = body.action === 'start' ? 'pending' : 'idle';
    return { authorizeUrl };
  });
  render(<RepositoryAuthorization provider="gitee" onConnected={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '连接 Gitee' }));
  await screen.findByRole('link', { name: '打开 Gitee 授权' });
  fireEvent.click(screen.getByRole('button', { name: '取消授权' }));
  await screen.findByRole('button', { name: '连接 Gitee' });
  expect(state.command).toHaveBeenCalledWith('/api/v1/connectors/gitee/authorization', {
    action: 'cancel',
    attemptId: undefined
  });
});
it('refuses a provider URL on another origin', async () => {
  state.get.mockResolvedValue({
    title: 'GitHub',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    permissionSummary: 'Read repositories',
    available: true,
    phase: 'idle'
  });
  state.command.mockResolvedValue({ authorizeUrl: 'https://evil.example/oauth/authorize' });
  render(<RepositoryAuthorization provider="github" onConnected={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '连接 GitHub' }));
  await screen.findByText('授权地址无效，请重试。');
  expect(vi.mocked(window.open).mock.calls.every(([url]) => url === 'about:blank')).toBe(true);
});
it('does not finish an existing attempt for a different connection target', async () => {
  state.get.mockResolvedValue({
    title: 'GitHub',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    permissionSummary: 'Read repositories',
    available: true,
    phase: 'ready',
    connectionId: 'different'
  });
  render(<RepositoryAuthorization provider="github" connectionId="target" onConnected={vi.fn()} />);
  await screen.findByRole('button', { name: '重新授权 GitHub' });
  expect(state.command).not.toHaveBeenCalled();
});
it('cancels abandoned browser consent when the entry unmounts', async () => {
  state.get.mockResolvedValue({
    title: 'GitHub',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    permissionSummary: 'Read repositories',
    available: true,
    phase: 'pending',
    authorizeUrl: 'https://github.com/login/oauth/authorize?state=fixture'
  });
  state.command.mockResolvedValue({ cancelled: true });
  const view = render(<RepositoryAuthorization provider="github" onConnected={vi.fn()} />);
  await screen.findByRole('button', { name: '取消授权' });
  view.unmount();
  await waitFor(() =>
    expect(state.command).toHaveBeenCalledWith('/api/v1/connectors/github/authorization', {
      action: 'cancel',
      attemptId: undefined
    })
  );
});
