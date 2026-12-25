import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import { apiCommand } from '@keeco/shared/api/client';
import { readHostBridge, type HostBridge } from '@keeco/shared/host/hostBridge';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
import { canContribute, connectionPhase } from './connection';
import { CommunityAuthorization } from './CommunityAuthorization';

const bridge = vi.hoisted(() => ({ current: null as object | null }));
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn() }));
vi.mock('@keeco/shared/authorizationWindow', () => ({
  reserveAuthorizationWindow: vi.fn(() => popup)
}));
vi.mock('@keeco/shared/host/hostBridge', () => ({
  readHostBridge: vi.fn(() => bridge.current)
}));

const popup = { navigate: vi.fn(), cancel: vi.fn() };

const now = Date.parse('2026-12-09T00:00:00Z');
const day = 86400000;
const settingsUrl = 'https://ops.example.test/admin/publish/tokens';
const requestUrl = settingsUrl + '?keeco=request_' + 'a'.repeat(64);

const unpaired: CommunityStatus = {
  enabled: true,
  authorization: { state: 'unchecked' },
  settingsUrl,
  authorizationRequest: null,
  authorizationNotice: null,
  reconnectRequired: false,
  account: null,
  expiresAt: null,
  credentialStorage: true,
  attribution: 'KeeCo用户<subject-one>'
};
const active: CommunityStatus = {
  ...unpaired,
  account: { id: 'user-one', username: '林一' },
  authorization: {
    state: 'verified',
    canPublish: true,
    scopes: ['skills:publish', 'capabilities:submit']
  },
  submissionsUrl: 'https://ops.example.test/admin/publish/mine?face=personal',
  expiresAt: new Date(now + 90 * day).toISOString()
};

function mount(status: CommunityStatus, pluginView = false) {
  const reload = vi.fn().mockResolvedValue(undefined);
  const view = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
    >
      <CommunityAuthorization status={status} pluginView={pluginView} now={now} reload={reload} />
    </QueryClientProvider>
  );
  return { reload, ...view };
}
const authorizeButton = () => screen.getByRole('button', { name: '前往社区授权' });

beforeEach(() => {
  bridge.current = null;
  vi.mocked(apiCommand).mockResolvedValue({ url: requestUrl });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('offers the first connection and opens the authorization page in the reserved window', async () => {
  const { reload } = mount(unpaired, true);
  expect(screen.getByRole('status').textContent).toBe('关联社区账号后，即可浏览社区市场。');
  expect(authorizeButton()).toBeTruthy();
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.navigate).toHaveBeenCalledOnce());
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/authorize', {
    returnTo: window.location.origin
  });
  expect(popup.navigate.mock.calls[0]![0]).toBe(requestUrl);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(popup.cancel).not.toHaveBeenCalled();
});

it('omits returnTo inside the desktop shell', async () => {
  const desktop = { focusWindow: vi.fn() } as unknown as HostBridge;
  bridge.current = desktop;
  vi.mocked(readHostBridge).mockReturnValue(desktop);
  mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(apiCommand).toHaveBeenCalledOnce());
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/authorize', {});
});

it('shows a permanent grant as never expiring instead of a date', () => {
  mount({
    ...active,
    permanent: true,
    expiresAt: new Date(now + 7 * day).toISOString()
  });
  expect(screen.getByText('授权永久有效')).toBeTruthy();
  expect(screen.queryByText('有效期至')).toBeNull();
  expect(screen.queryByText('灵玑授权即将到期，可在社区续期。')).toBeNull();
});

it('keeps the authorize button unavailable while the credential vault is not ready', () => {
  mount({ ...unpaired, credentialStorage: false }, true);
  expect(authorizeButton().hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe('凭据库尚未就绪。');
});

it('links the same drawer body to authorize again when unpaired outside the plugin view', () => {
  mount(unpaired);
  expect(screen.getByRole('heading').textContent).toBe('关联灵玑社区账号');
  expect(authorizeButton()).toBeTruthy();
});

const identityReviewError = () =>
  new ApiError(403, '社区尚未信任当前 KeeCo 身份，请联系运营方核验主机配置。', {
    error: { code: 'community_identity_untrusted', message: '社区尚未信任当前 KeeCo 身份。' },
    settingsUrl: 'https://ops.example.test/admin/publish/identity'
  });

it('reports an untrusted identity with a direct review link and a retry', async () => {
  vi.mocked(apiCommand).mockRejectedValue(identityReviewError());
  const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
  const { reload } = mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.cancel).toHaveBeenCalledOnce());
  expect(popup.navigate).not.toHaveBeenCalled();
  expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain(
    '社区尚未信任当前 KeeCo 身份，请先在社区完成实名核验。'
  );
  const review = screen.getByRole('button', { name: '去社区完成实名核验' });
  expect(screen.getByRole('button', { name: '重试授权' })).toBeTruthy();
  expect(screen.queryByText('若浏览器未打开，可复制链接继续：')).toBeNull();
  fireEvent.click(review);
  expect(open).toHaveBeenCalledWith(
    'https://ops.example.test/admin/publish/identity',
    '_blank',
    'noopener,noreferrer'
  );
  expect(screen.queryByText('若浏览器未打开，可复制链接继续：')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

it('falls back to a copyable review link when no in-app window can be confirmed', async () => {
  vi.mocked(apiCommand).mockRejectedValue(identityReviewError());
  vi.spyOn(window, 'open').mockReturnValue(null);
  mount(unpaired, true);
  fireEvent.click(authorizeButton());
  const review = await screen.findByRole('button', { name: '去社区完成实名核验' });
  fireEvent.click(review);
  expect(screen.getByText('若浏览器未打开，可复制链接继续：')).toBeTruthy();
  expect(screen.getByText('https://ops.example.test/admin/publish/identity')).toBeTruthy();
  expect(screen.getByRole('button', { name: '复制核验链接' })).toBeTruthy();
});

it('cancels the reserved window and reports an authorize request that failed', async () => {
  vi.mocked(apiCommand).mockRejectedValue(new ApiError(502, '无法连接灵玑运营站。'));
  mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.cancel).toHaveBeenCalledOnce());
  expect((await screen.findByRole('alert')).textContent).toBe('无法连接灵玑运营站。');
});

it('attaches to the pending grant and reloads without opening the window', async () => {
  vi.mocked(apiCommand).mockResolvedValue({ attached: true });
  const { reload } = mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.cancel).toHaveBeenCalledOnce());
  expect(popup.navigate).not.toHaveBeenCalled();
  expect(await screen.findByText('检测到待使用的社区授权，已直接换取凭据。')).toBeTruthy();
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('reopens the normal authorization window when the pending grant is gone', async () => {
  vi.mocked(apiCommand).mockResolvedValue({
    url: requestUrl,
    expiresAt: new Date(now + 600000).toISOString()
  });
  const { reload } = mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.navigate).toHaveBeenCalledOnce());
  expect(popup.navigate.mock.calls[0]![0]).toBe(requestUrl);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('reports an expired pending grant when the direct exchange is refused', async () => {
  vi.mocked(apiCommand).mockRejectedValue(new ApiError(410, '社区授权请求已过期，请重新发起。'));
  mount(unpaired, true);
  fireEvent.click(authorizeButton());
  await waitFor(() => expect(popup.cancel).toHaveBeenCalledOnce());
  expect((await screen.findByRole('alert')).textContent).toBe('社区授权请求已过期，请重新发起。');
});

it('shows the pending web authorization with continue and copy actions', () => {
  mount({
    ...unpaired,
    authorizationRequest: { url: requestUrl, expiresAt: new Date(now + 600000).toISOString() }
  });
  expect(screen.getByRole('status').textContent).toBe('网页授权中，请前往网页操作。');
  const link = screen.getByRole('link', { name: '继续社区授权' }) as HTMLAnchorElement;
  expect(link.href).toBe(requestUrl);
  expect(link.target).toBe('_blank');
  expect(screen.getByRole('button', { name: '复制授权链接' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '前往社区授权' })).toBeNull();
});

it('reports a denied authorization until a new request starts', () => {
  mount({ ...unpaired, authorizationNotice: 'denied' });
  expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('你已拒绝本次授权。');
  expect(authorizeButton()).toBeTruthy();
});

it('reports an expired authorization request and offers a fresh one', () => {
  mount({ ...unpaired, authorizationNotice: 'expired' });
  expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain(
    '授权请求已过期，请重新发起。'
  );
  expect(authorizeButton()).toBeTruthy();
});

it('reports a community that cannot be reached while the request still stands', () => {
  mount({
    ...unpaired,
    authorizationRequest: { url: requestUrl, expiresAt: new Date(now + 600000).toISOString() },
    authorizationNotice: 'unreachable'
  });
  expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain(
    '暂时无法连接社区核验授权，请稍后重试。'
  );
});

it('shows the verified identity and manages its posting scopes and disconnect', async () => {
  const { reload } = mount(active);
  expect(screen.getByRole('status').textContent).toBe('社区身份已核验');
  fireEvent.click(screen.getByRole('button', { name: '管理社区授权' }));
  expect(screen.getByText('投稿权限').nextElementSibling!.textContent).toBe('技能 · 插件和智能体');
  const renew = screen.getByRole('link', { name: '去社区管理或续期' }) as HTMLAnchorElement;
  expect(renew.href).toBe(settingsUrl);
  vi.mocked(apiCommand).mockResolvedValue({ ...active, account: null });
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/disconnect', {})
  );
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('points to community profile verification before posting is allowed', () => {
  const profile: CommunityStatus = {
    ...active,
    authorization: { state: 'verified', canPublish: false, scopes: ['skills:publish'] }
  };
  mount(profile);
  expect(screen.getByRole('status').textContent).toBe(
    '完成社区实名认证后，即可使用已获授权的投稿功能。'
  );
  const verify = screen.getByRole('link', {
    name: '前往社区实名认证'
  }) as HTMLAnchorElement;
  expect(verify.href).toBe('https://ops.example.test/admin/publish/profile');
  fireEvent.click(screen.getByRole('button', { name: '管理社区授权' }));
  expect(screen.getByText('投稿权限').nextElementSibling!.textContent).toBe('待实名认证');
});

it('asks to authorize again after the grant expires', () => {
  mount({ ...active, expiresAt: new Date(now - day).toISOString() });
  expect(screen.getByRole('status').textContent).toBe('灵玑授权已到期，请重新授权。');
  expect(authorizeButton()).toBeTruthy();
});

it('warns while the grant is close to expiring', () => {
  mount({ ...active, expiresAt: new Date(now + 3 * day).toISOString() });
  expect(screen.getByRole('status').textContent).toBe('社区身份已核验');
  expect(screen.getByText('灵玑授权即将到期，可在社区续期。')).toBeTruthy();
});

it('asks to reconnect after the connection is invalidated', () => {
  mount({ ...active, reconnectRequired: true, account: null, expiresAt: null });
  expect(screen.getByRole('status').textContent).toBe('社区授权已失效，请重新授权。');
  expect(authorizeButton()).toBeTruthy();
});

it('offers re-verification while the community identity cannot be checked', async () => {
  const { reload } = mount({ ...active, authorization: { state: 'unavailable' } });
  expect(screen.getByRole('status').textContent).toBe('暂时无法核验社区身份');
  expect(screen.queryByRole('button', { name: '前往社区授权' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('maps every stored state to one phase and gates contributions by scope', () => {
  expect(connectionPhase(unpaired, now)).toBe('unpaired');
  expect(connectionPhase(active, now)).toBe('active');
  expect(connectionPhase({ ...active, authorization: { state: 'unavailable' } }, now)).toBe(
    'unavailable'
  );
  expect(
    connectionPhase(
      {
        ...active,
        authorization: { state: 'verified', canPublish: false, scopes: ['skills:publish'] }
      },
      now
    )
  ).toBe('profile');
  expect(connectionPhase({ ...active, expiresAt: new Date(now - day).toISOString() }, now)).toBe(
    'expired'
  );
  expect(connectionPhase({ ...active, reconnectRequired: true }, now)).toBe('reconnect');
  expect(canContribute(active, 'skills', now)).toBe(true);
  expect(canContribute(active, 'plugins', now)).toBe(true);
  expect(canContribute(active, 'mcp', now)).toBe(false);
  expect(canContribute({ ...active, authorization: { state: 'unchecked' } }, 'skills', now)).toBe(
    false
  );
});

it('requires confirmation before a linked community account is disconnected from the plugin detail', async () => {
  const close = vi.fn(),
    reload = vi.fn().mockResolvedValue(undefined);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CommunityAuthorization status={active} now={now} reload={reload} onClose={close} />
    </QueryClientProvider>
  );
  expect(screen.getByText('林一')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  expect(screen.getByRole('dialog', { name: '断开灵玑社区连接？' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/disconnect', {});
  expect(close).toHaveBeenCalledOnce();
});

it('reviews Community access before asking the site to authorize the user', async () => {
  const close = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CommunityAuthorization status={unpaired} now={now} reload={vi.fn()} onClose={close} />
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: '前往关联' });
  expect(screen.getByText('提交作品还需实名认证和对应投稿权限。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalledOnce();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(popup.navigate).not.toHaveBeenCalled();
});
