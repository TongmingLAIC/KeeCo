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

it('opens GitHub repository selection and completes the installed app without token input', async () => {
  const installationUrl = 'https://github.com/apps/keeco-test/installations/new';
  const connection = { connectionId: 'github-managed', connectorId: 'github' };
  let phase = 'installation';
  state.get.mockImplementation(async () => ({
    available: true,
    mode: 'github-app',
    attemptId: 'managed-attempt',
    installationUrl,
    phase
  }));
  state.command.mockImplementation(async (_path, body) => {
    if (body.action === 'check-installation') {
      phase = 'ready';
      return { installed: true };
    }
    phase = 'connected';
    return { connection };
  });
  const onConnected = vi.fn();
  render(<RepositoryAuthorization provider="github" onConnected={onConnected} />);
  const installation = await screen.findByRole('link', { name: '在 GitHub 选择仓库' });
  expect(installation.getAttribute('href')).toBe(installationUrl);
  expect(screen.queryByLabelText('GitHub 个人访问令牌')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '检查仓库访问权限' }));
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
});

it('saves only checked Gitee repositories across pagination', async () => {
  const connection = { connectionId: 'gitee-managed', connectorId: 'gitee' };
  let phase = 'selection';
  state.get.mockImplementation(async () => ({
    available: true,
    mode: 'gitee-selection',
    attemptId: 'managed-attempt',
    phase
  }));
  state.command.mockImplementation(async (_path, body) => {
    if (body.action === 'repository-page')
      return {
        page: body.page,
        hasMore: body.page === 1,
        repositories: [
          body.page === 1
            ? { externalId: '11', fullName: 'owner/selected' }
            : { externalId: '22', fullName: 'owner/other' }
        ]
      };
    phase = 'connected';
    return { connection };
  });
  const onConnected = vi.fn();
  render(<RepositoryAuthorization provider="gitee" onConnected={onConnected} />);
  const selected = await screen.findByRole('checkbox', { name: 'owner/selected' });
  expect(
    (screen.getByRole('button', { name: '保存仓库访问权限' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(screen.queryByLabelText('Gitee 个人访问令牌')).toBeNull();
  fireEvent.click(selected);
  fireEvent.click(screen.getByRole('button', { name: '加载更多仓库' }));
  await screen.findByRole('checkbox', { name: 'owner/other' });
  expect((selected as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '保存仓库访问权限' }));
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
  expect(state.command).toHaveBeenCalledWith('/api/v1/connectors/gitee/authorization', {
    action: 'complete',
    attemptId: 'managed-attempt',
    repositoryIds: ['11']
  });
});

it('delivers verified consent once when the user checks the status before the next poll', async () => {
  const onConnected = vi.fn();
  const status = {
    available: true,
    title: 'GitHub',
    phase: 'pending',
    mode: 'github-app',
    attemptId: 'grant'
  };
  state.get.mockResolvedValue(status);
  render(
    <RepositoryAuthorization
      review={{ logo: null, onClose: vi.fn() }}
      provider="github"
      onConnected={onConnected}
    />
  );
  const check = await screen.findByRole('button', { name: '检查状态' });
  await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
  const connection = { connectionId: 'verified' };
  state.get.mockResolvedValue({ ...status, phase: 'connected', connection });
  fireEvent.click(check);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
  expect(onConnected).toHaveBeenCalledTimes(1);
  expect(state.command).not.toHaveBeenCalled();
});

it('keeps private token entry behind the catalog permission review', async () => {
  state.get.mockResolvedValue({ available: false, permissionSummary: '仓库读写', phase: 'idle' });
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose: vi.fn() }}
      onConnected={vi.fn()}
    />
  );
  await screen.findByText('仓库读写');
  expect(screen.queryByLabelText('GitHub 个人访问令牌')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '使用访问令牌' }));
  const input = await screen.findByLabelText('GitHub 个人访问令牌');
  const submit = screen.getByRole('button', { name: '使用令牌连接' }) as HTMLButtonElement;
  expect(input.getAttribute('type')).toBe('password');
  expect(submit.disabled).toBe(true);
  expect(submit.form).toBe(input.closest('form'));
  expect(window.open).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
});

it('rechecks catalog OAuth availability without starting consent', async () => {
  state.get.mockResolvedValue({ available: false, phase: 'idle' });
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose: vi.fn() }}
      onConnected={vi.fn()}
    />
  );
  const retry = await screen.findByRole('button', { name: '重新检查网页授权' });
  state.get.mockResolvedValue({ available: true, mode: 'github-app', phase: 'idle' });
  fireEvent.click(retry);
  await screen.findByRole('button', { name: '选择仓库' });
  expect(screen.queryByRole('button', { name: '使用访问令牌' })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
});

it('summarizes only selected repositories in the Gitee catalog review before saving', async () => {
  state.get.mockResolvedValue({
    available: true,
    mode: 'gitee-selection',
    phase: 'selection',
    attemptId: 'gitee-catalog'
  });
  state.command.mockResolvedValue({
    page: 1,
    hasMore: false,
    repositories: [{ externalId: '42', fullName: 'example/project' }]
  });
  render(
    <RepositoryAuthorization
      provider="gitee"
      review={{ logo: null, onClose: vi.fn() }}
      onConnected={vi.fn()}
    />
  );
  const selected = await screen.findByRole('checkbox', { name: 'example/project' });
  const save = screen.getByRole('button', { name: '保存选择' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(selected);
  expect(screen.getByRole('status').textContent).toContain('已选择 1 个仓库');
  expect(save.disabled).toBe(false);
  fireEvent.click(selected);
  expect(save.disabled).toBe(true);
  expect(state.command).toHaveBeenCalledTimes(1);
});
