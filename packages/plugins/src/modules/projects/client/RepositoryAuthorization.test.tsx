import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '@keeco/shared/api/errors';
import { RepositoryAuthorization } from './RepositoryAuthorization';
const state = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: state.get, apiCommand: state.command }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(cleanup);
it('opens the owning plugin when authorization cannot start', async () => {
  state.get.mockResolvedValue({ available: true, mode: 'github-app', phase: 'idle' });
  state.command.mockRejectedValueOnce(
    new ApiError(503, '插件暂不可用', { error: { code: 'plugin_unavailable' } })
  );
  const onClose = vi.fn();
  const navigate = vi.fn();
  render(
    <MemoryRouter>
      <RepositoryAuthorization
        provider="github"
        review={{ logo: null, onClose, authorizationWindow: { navigate, cancel: vi.fn() } }}
        onConnected={vi.fn()}
      />
    </MemoryRouter>
  );
  const link = await screen.findByRole('link', { name: '查看插件 GitHub' });
  expect(link.getAttribute('href')).toBe('/market/plugins?plugin=%40keeco%2Fplugins%2Fgithub');
  expect(screen.queryByText('请使用新链接')).toBeNull();
  expect(screen.queryByRole('button', { name: '重新授权' })).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(onClose).toHaveBeenCalledOnce();
});
it.each([
  { provider: 'github', name: 'GitHub', catalog: false, mode: undefined, connect: '连接 GitHub' },
  { provider: 'github', name: 'GitHub', catalog: true, mode: 'github-app', connect: '连接 GitHub' },
  {
    provider: 'gitee',
    name: 'Gitee',
    catalog: true,
    mode: 'gitee-selection',
    connect: '连接 Gitee'
  }
])(
  'rechecks $name web authorization without requesting credentials (catalog $catalog)',
  async ({ provider, name, catalog, mode, connect }) => {
    state.get.mockResolvedValue({ available: false, phase: 'idle' });
    const { container } = render(
      <RepositoryAuthorization
        provider={provider}
        review={catalog ? { logo: null, onClose: vi.fn() } : undefined}
        onConnected={vi.fn()}
      />
    );
    await screen.findByText('此服务的网页授权尚未启用。');
    expect(screen.getByText(`请在服务端配置 ${name} 网页授权，然后重试。`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: connect })).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).not.toContain('令牌');
    state.get.mockResolvedValue({ available: true, mode, phase: 'idle' });
    fireEvent.click(screen.getByRole('button', { name: catalog ? '重新检查网页授权' : '重试' }));
    await screen.findByRole('button', { name: connect });
    expect(container.textContent).not.toContain('令牌');
    expect(window.open).not.toHaveBeenCalled();
    expect(state.command).not.toHaveBeenCalled();
  }
);
it.each([
  {
    provider: 'github',
    name: 'GitHub',
    authorizeUrl: 'https://github.com/login/oauth/authorize?state=fixture'
  },
  {
    provider: 'gitee',
    name: 'Gitee',
    authorizeUrl: 'https://gitee.com/oauth/authorize?state=fixture'
  }
])(
  'reauthorizes an existing $name connection only through web consent',
  async ({ provider, name, authorizeUrl }) => {
    state.get.mockResolvedValue({ available: false, phase: 'idle' });
    const { container } = render(
      <RepositoryAuthorization provider={provider} connectionId="target" onConnected={vi.fn()} />
    );
    await screen.findByText('此服务的网页授权尚未启用。');
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).not.toContain('令牌');
    const status = {
      available: true,
      mode: provider === 'gitee' ? 'gitee-selection' : undefined
    };
    state.get.mockResolvedValue({ ...status, phase: 'idle' });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const start = await screen.findByRole('button', { name: `重新授权 ${name}` });
    const grant = { authorizeUrl, attemptId: 'grant' };
    state.get.mockResolvedValue({ ...status, ...grant, connectionId: 'target', phase: 'pending' });
    state.command.mockResolvedValue(grant);
    fireEvent.click(start);
    const link = await screen.findByRole('link', { name: `打开 ${name} 授权` });
    expect(link.getAttribute('href')).toBe(authorizeUrl);
    expect(state.command).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/connectors/${provider}/authorization`,
      {
        action: 'start',
        connectionId: 'target'
      }
    );
  }
);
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

it('detects GitHub repository access on a timer and finishes once without another click', async () => {
  const installationUrl = 'https://github.com/apps/keeco-test/installations/new';
  const connection = { connectionId: 'github-managed', connectorId: 'github' };
  let phase = 'installation';
  let installed = false;
  state.get.mockImplementation(async () => ({
    available: true,
    mode: 'github-app',
    attemptId: 'managed-attempt',
    installationUrl,
    phase
  }));
  state.command.mockImplementation(async (_path, body) => {
    if (body.action === 'check-installation') {
      if (installed) phase = 'ready';
      return { installed };
    }
    phase = 'connected';
    return { connection };
  });
  const onConnected = vi.fn();
  vi.useFakeTimers();
  try {
    await act(async () => {
      render(
        <RepositoryAuthorization
          provider="github"
          review={{ logo: null, onClose: vi.fn() }}
          onConnected={onConnected}
        />
      );
    });
    expect(screen.getByRole('link', { name: '重新打开' }).getAttribute('href')).toBe(
      installationUrl
    );
    expect(screen.getByRole('status').textContent).toContain('选好仓库后，KeeCo 会自动完成连接。');
    expect(screen.queryByRole('button', { name: '检查仓库访问权限' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(onConnected).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    installed = true;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(connection);
    expect(state.command.mock.calls.map(([, body]) => body.action)).toEqual([
      'check-installation',
      'check-installation',
      'complete'
    ]);
    expect(window.open).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

const checkingGithub = {
  available: true,
  mode: 'github-app',
  phase: 'installation',
  attemptId: 'checking',
  installationUrl: 'https://github.com/apps/keeco-test/installations/new'
};

it('shows a failed repository check without reopening GitHub and retries the same attempt immediately', async () => {
  const authorizationWindow = { navigate: vi.fn(), cancel: vi.fn() };
  const onConnected = vi.fn();
  const connection = { connectionId: 'github-verified', connectorId: 'github' };
  const reason = '仓库服务的请求额度已用完，请稍后重试。';
  state.get.mockResolvedValue({ ...checkingGithub, error: reason });
  let finish!: () => void;
  const check = new Promise((resolve) => {
    finish = () => resolve({ installed: true });
  });
  state.command.mockImplementation(async (_path, body) =>
    body.action === 'check-installation' ? check : { connection }
  );
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose: vi.fn(), authorizationWindow }}
      onConnected={onConnected}
    />
  );
  await screen.findByRole('heading', { name: '暂时无法确认仓库权限' });
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByRole('link', { name: '重新打开' })).toBeNull();
  expect(authorizationWindow.navigate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  fireEvent.focus(window);
  expect(state.command).toHaveBeenCalledExactlyOnceWith('/api/v1/connectors/github/authorization', {
    action: 'check-installation',
    attemptId: 'checking'
  });
  state.get
    .mockResolvedValueOnce({ ...checkingGithub, phase: 'ready' })
    .mockResolvedValue({ ...checkingGithub, phase: 'connected', connection });
  await act(async () => finish());
  expect(onConnected).toHaveBeenCalledExactlyOnceWith(connection);
  expect(state.command.mock.calls.map(([, body]) => body.action)).toEqual([
    'check-installation',
    'complete'
  ]);
});

it('distinguishes a failed check from a confirmed empty repository selection', async () => {
  state.get.mockResolvedValueOnce(checkingGithub).mockRejectedValueOnce(new Error('offline'));
  const reason = '无法连接 GitHub 仓库服务，请稍后重试。';
  state.command
    .mockRejectedValueOnce(new ApiError(502, reason))
    .mockResolvedValue({ installed: false });
  render(<RepositoryAuthorization provider="github" onConnected={vi.fn()} />);
  await screen.findByRole('link', { name: '在 GitHub 选择仓库' });
  fireEvent.focus(window);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法确认仓库权限');
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('link', { name: '在 GitHub 选择仓库' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(state.command).toHaveBeenCalledTimes(2);
});

it('uses the host check result when saving needs another repository lookup', async () => {
  const ready = { ...checkingGithub, phase: 'ready' };
  const reason = '仓库服务的请求额度已用完，请稍后重试。';
  state.get
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce(ready)
    .mockResolvedValue({ ...checkingGithub, error: reason });
  state.command
    .mockRejectedValueOnce(new ApiError(502, 'request failed'))
    .mockResolvedValue({ installed: false });
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose: vi.fn() }}
      onConnected={vi.fn()}
    />
  );
  await screen.findByRole('heading', { name: '暂时无法确认仓库权限' });
  expect(screen.getByRole('alert').textContent).toContain(reason);
  expect(screen.queryByText('request failed')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('heading', { name: '在 GitHub 选择仓库' });
  expect(state.command.mock.calls.map(([, body]) => body.action)).toEqual([
    'complete',
    'check-installation'
  ]);
});

it('stops checking when the host reports expired authorization', async () => {
  state.get
    .mockResolvedValueOnce(checkingGithub)
    .mockResolvedValue({ ...checkingGithub, phase: 'failed', error: '授权已失效，请重新授权。' });
  state.command.mockRejectedValueOnce(new ApiError(409, 'authorization expired'));
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose: vi.fn() }}
      onConnected={vi.fn()}
    />
  );
  await screen.findByRole('heading', { name: '在 GitHub 选择仓库' });
  fireEvent.focus(window);
  await screen.findByRole('button', { name: '重新授权' });
  fireEvent.focus(window);
  expect(state.command).toHaveBeenCalledTimes(1);
});

it('ignores a repository check that finishes after the user cancels', async () => {
  const onConnected = vi.fn();
  const onClose = vi.fn();
  let finish!: () => void;
  const probe = new Promise((resolve) => {
    finish = () => resolve({ installed: true });
  });
  state.get.mockResolvedValue({
    available: true,
    phase: 'installation',
    mode: 'github-app',
    attemptId: 'abandoned'
  });
  state.command.mockImplementation(async (_path, body) =>
    body.action === 'check-installation' ? probe : { cancelled: true }
  );
  render(
    <RepositoryAuthorization
      provider="github"
      review={{ logo: null, onClose }}
      onConnected={onConnected}
    />
  );
  await screen.findByRole('heading', { name: '在 GitHub 选择仓库' });
  const cancel = screen.getByRole('button', { name: '取消' });
  fireEvent.focus(window);
  fireEvent.focus(window);
  fireEvent.click(cancel);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  state.get.mockResolvedValue({ available: true, phase: 'ready', attemptId: 'abandoned' });
  await act(async () => finish());
  expect(state.command.mock.calls.map(([, body]) => body.action)).toEqual([
    'check-installation',
    'cancel'
  ]);
  expect(onConnected).not.toHaveBeenCalled();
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

it('delivers verified consent once when KeeCo regains focus before the next poll', async () => {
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
  await screen.findByText('正在连接 GitHub');
  expect(screen.queryByRole('button', { name: '检查状态' })).toBeNull();
  await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
  const connection = { connectionId: 'verified' };
  state.get.mockResolvedValue({ ...status, phase: 'connected', connection });
  fireEvent.focus(window);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(connection));
  expect(onConnected).toHaveBeenCalledTimes(1);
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
