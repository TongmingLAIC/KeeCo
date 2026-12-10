import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import type { AuthUser } from '../../shared/auth/AuthContext';
import { apiRequest } from '../../shared/api/client';
import { parseDesktopDownloads } from '../../shared/host/desktopDownloads';
import { useApplicationDownloads } from '../../shared/host/useApplicationDownloads';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';

const state = vi.hoisted(() => ({
  user: null as AuthUser | null,
  logout: vi.fn(),
  login: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: state.user, status: 'authenticated', logout: state.logout })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: state.login }) };
});

vi.mock('../../shared/api/client', () => ({ apiRequest: vi.fn() }));
vi.mock('@keeco/shared/hooks', () => ({ useAppNotifications: () => ({ data: { data: [] } }) }));
vi.mock('../../shared/host/useHostFeature', () => ({ useHostFeature: () => true }));
afterEach(() => vi.unstubAllGlobals());

function Location() {
  const location = useLocation();
  return (
    <output
      aria-label="当前位置"
      data-search={location.search}
      data-return={location.state?.settingsReturnTo}
    >
      {location.pathname}
    </output>
  );
}
function show(beforeNavigate?: () => boolean) {
  render(
    <MemoryRouter initialEntries={['/files?q=doc']}>
      <App>
        <WorkspaceAccountMenu beforeNavigate={beforeNavigate} />
        <Location />
      </App>
    </MemoryRouter>
  );
}
beforeEach(() => {
  state.user = {
    kind: 'local-owner',
    ownerId: 'owner-from-host',
    deviceId: 'device-from-host',
    deviceName: '我的电脑',
    id: 'internal-user',
    tenantId: 'local-scope',
    name: '',
    email: '',
    roles: []
  };
  vi.mocked(apiRequest).mockReset().mockResolvedValue({ scopes: [] });
  state.logout.mockReset();
  state.login.mockReset();
});
it('offers device and connection entry points without an account or logout action', async () => {
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  await screen.findByRole('menu', { name: '应用菜单' });
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    '我的电脑',
    '设置',
    '通知',
    '应用程序',
    '帮助'
  ]);
  expect(screen.queryByText('退出登录')).toBeNull();
  expect(screen.queryByText('default')).toBeNull();
  expect(screen.getByRole('menuitem', { name: '我的电脑' }).getAttribute('href')).toBe(
    '/profile/devices'
  );
  expect(screen.queryByRole('menuitem', { name: '连接' })).toBeNull();
  expect(state.logout).not.toHaveBeenCalled();
  expect(state.login).not.toHaveBeenCalled();
});
it('opens authorized management entries when the local owner uses a browser', async () => {
  state.user = {
    ...state.user!,
    productSurface: 'application',
    managementAvailable: true,
    roles: ['system_admin']
  };
  vi.mocked(apiRequest).mockResolvedValue({
    scopes: [
      { tenantId: 'local-scope', userId: 'internal-user', roles: ['tenant_admin'] },
      { tenantId: '', userId: 'internal-user', roles: ['system_admin'] }
    ]
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  expect((await screen.findByRole('menuitem', { name: '控制台' })).getAttribute('href')).toBe(
    '/console'
  );
  expect(screen.getByRole('menuitem', { name: '平台管理' }).getAttribute('href')).toBe('/platform');
  expect(screen.queryByText('登录 KeeCo')).toBeNull();
  expect(screen.queryByText('退出登录')).toBeNull();
});
it('supports keyboard traversal and restores focus on Escape', async () => {
  show();
  const trigger = screen.getByRole('button', { name: '应用菜单' });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '我的电脑' }))
  );
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '设置' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});
it('retains Web account identity and explicit logout confirmation', async () => {
  state.user = {
    kind: 'account',
    accountId: 'cloud-account',
    id: 'cloud-user',
    name: '小林',
    email: 'lin@example.test',
    roles: []
  };
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  await screen.findByRole('menu', { name: '应用菜单' });
  expect(screen.getByRole('menuitem', { name: /小林/ }).getAttribute('href')).toBe('/profile');
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  expect(await screen.findByText('确定退出当前账号？')).toBeTruthy();
  expect(state.logout).not.toHaveBeenCalled();
});

it.each([
  { scopes: [{ tenantId: '', roles: ['system_admin'] }], platform: true, console: false },
  { scopes: [{ tenantId: 'enterprise', roles: ['tenant_admin'] }], platform: false, console: true },
  {
    scopes: [
      { tenantId: '', roles: ['system_admin'] },
      { tenantId: 'enterprise', roles: ['tenant_admin'] }
    ],
    platform: true,
    console: true
  },
  { scopes: [], platform: false, console: false }
])(
  'exposes only live authorized management entries: $platform / $console',
  async ({ scopes, platform, console: consoleAccess }) => {
    state.user = {
      kind: 'account',
      accountId: 'account',
      id: 'user',
      name: '小林',
      email: '',
      roles: ['system_admin'],
      productSurface: 'web'
    };
    vi.mocked(apiRequest).mockResolvedValue({ scopes });
    show();
    fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
    await waitFor(() => expect(screen.queryByText('读取管理权限')).toBeNull());
    expect(Boolean(screen.queryByRole('menuitem', { name: '平台管理' }))).toBe(platform);
    expect(Boolean(screen.queryByRole('menuitem', { name: '控制台' }))).toBe(consoleAccess);
    if (platform || consoleAccess) {
      fireEvent.click(screen.getByRole('menuitem', { name: platform ? '平台管理' : '控制台' }));
      expect(screen.getByLabelText('当前位置').textContent).toBe(
        platform ? '/platform' : '/console'
      );
      expect(screen.getByRole('button', { name: '应用菜单' }).getAttribute('aria-expanded')).toBe(
        'false'
      );
    }
  }
);
it('recovers a failed management lookup without granting access from account roles', async () => {
  state.user = {
    kind: 'account',
    accountId: 'account',
    id: 'user',
    name: '小林',
    email: '',
    roles: ['system_admin'],
    productSurface: 'web'
  };
  vi.mocked(apiRequest)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ scopes: [{ tenantId: '', roles: ['system_admin'] }] });
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  const retry = await screen.findByRole('menuitem', { name: '重新读取管理权限' });
  expect(screen.queryByRole('menuitem', { name: '平台管理' })).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByRole('menuitem', { name: '平台管理' })).toBeTruthy();
});

it('chooses among enterprises over the originating workspace before navigating', async () => {
  state.user = { ...state.user!, managementAvailable: true };
  vi.mocked(apiRequest).mockResolvedValue({
    active: null,
    scopes: [
      { tenantId: 'first', userId: 'one', name: '研发团队', roles: ['tenant_admin'] },
      { tenantId: 'second', userId: 'two', name: '设计团队', roles: ['tenant_admin'] }
    ]
  });
  show();
  const trigger = screen.getByRole('button', { name: '应用菜单' });
  async function enterConsole() {
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('menuitem', { name: '控制台' }));
    return screen.findByRole('dialog', { name: '进入企业管理' });
  }
  await enterConsole();
  expect(screen.getByLabelText('当前位置').textContent).toBe('/files');
  fireEvent.keyDown(screen.getByRole('button', { name: '取消' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.getByLabelText('当前位置').getAttribute('data-search')).toBe('?q=doc');
  const dialog = await enterConsole();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '管理范围' }));
  fireEvent.click(await screen.findByText('设计团队'));
  fireEvent.click(screen.getByRole('button', { name: '进入管理' }));
  expect(screen.getByLabelText('当前位置').textContent).toBe('/console');
  expect(screen.getByLabelText('当前位置').getAttribute('data-search')).toBe('?tid=second');
  expect(dialog.isConnected).toBe(false);
  expect(vi.mocked(apiRequest).mock.calls.every(([, options]) => !options?.method)).toBe(true);
});

it('keeps a refused navigation in place and preserves the file location when settings opens', async () => {
  const guard = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  show(guard);
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  const settings = await screen.findByRole('menuitem', { name: '设置' });
  fireEvent.click(settings);
  expect(screen.getByLabelText('当前位置').textContent).toBe('/files');
  fireEvent.click(settings);
  expect(screen.getByLabelText('当前位置').textContent).toBe('/settings');
  expect(screen.getByLabelText('当前位置').getAttribute('data-return')).toBe('/files?q=doc');
});

it.each([
  {
    host: 'Web',
    origin: 'https://downloads.example.test',
    channel: 'stable' as const,
    version: '1.2.3',
    invitation: 'Prod1234',
    apk: 'KeeCo-1.2.3-android-production.apk'
  },
  {
    host: 'desktop',
    origin: 'https://test-downloads.example.test',
    channel: 'beta' as const,
    version: '1.2.3-beta.1',
    invitation: 'Test1234',
    apk: 'KeeCo-1.2.3-beta.1-android.apk'
  }
])(
  'opens only the $channel installers for the $host menu and supports keyboard navigation',
  async ({ host, origin, channel, version, invitation, apk }) => {
    if (host === 'desktop')
      vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    const url = `${origin}/downloads/desktop/v${version}/KeeCo-${version}-mac-arm64.dmg`;
    const androidApkPath = `/downloads/mobile/android/v${version}/${apk}`;
    const iosTestFlightUrl = `https://testflight.apple.com/join/${invitation}`;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          publisher: {
            origin,
            channel,
            mobilePlatforms: ['android', 'ios'],
            androidApkPath,
            iosTestFlightUrl
          }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          JSON.stringify({
            schemaVersion: 1,
            downloads: [
              {
                platform: 'darwin',
                arch: 'arm64',
                version,
                url,
                bytes: 42,
                sha256: 'a'.repeat(64),
                acceptance: ''
              }
            ]
          })
      });
    vi.stubGlobal('fetch', fetcher);
    const guard = vi.fn().mockReturnValue(false);
    show(guard);
    fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
    const apps = await screen.findByRole('menuitem', { name: '应用程序' });
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.mouseEnter(apps);
    const installer = await screen.findByRole('menuitem', { name: '下载 macOS Apple 芯片' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/public/v1/download-publisher',
      `${origin}/downloads/desktop/channels/${channel}/downloads.json`
    ]);
    expect(installer.getAttribute('href')).toBe(url);
    expect(installer.hasAttribute('download')).toBe(true);
    expect(installer.hasAttribute('aria-haspopup')).toBe(false);
    expect(
      screen.getByRole('menuitem', { name: /Windows.*暂未提供/ }).hasAttribute('disabled')
    ).toBe(true);
    fireEvent.keyDown(apps, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(installer);
    fireEvent.keyDown(installer, { key: 'ArrowDown' });
    const android = screen.getByRole('menuitem', { name: 'Android' });
    expect(document.activeElement).toBe(android);
    fireEvent.keyDown(android, { key: 'ArrowRight' });
    const code = await screen.findByRole('menuitem', { name: 'Android 下载二维码' });
    expect(code.getAttribute('href')).toBe(origin + androidApkPath);
    expect(code.querySelector('.keeco-qr')).toBeTruthy();
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(code, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(android);
    fireEvent.keyDown(android, { key: 'ArrowDown' });
    const ios = screen.getByRole('menuitem', { name: 'iOS' });
    expect(document.activeElement).toBe(ios);
    fireEvent.keyDown(ios, { key: 'ArrowRight' });
    const iosCode = await screen.findByRole('menuitem', { name: 'iOS 下载二维码' });
    expect(iosCode.getAttribute('href')).toBe(iosTestFlightUrl);
    fireEvent.keyDown(iosCode, { key: 'ArrowLeft' });
    fireEvent.keyDown(ios, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(apps);
    expect(apps.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(apps);
    fireEvent.click(await screen.findByRole('menuitem', { name: '下载 macOS Apple 芯片' }));
    expect(guard).not.toHaveBeenCalled();
  }
);

it('rejects installers from another release origin and duplicate catalog targets', () => {
  const publisher = {
    origin: 'https://test-downloads.example.test',
    channel: 'beta' as const,
    mobilePlatforms: []
  };
  const download = {
    platform: 'darwin',
    arch: 'arm64',
    version: '1.2.3-beta.1',
    url: publisher.origin + '/downloads/desktop/v1.2.3-beta.1/KeeCo-1.2.3-beta.1-mac-arm64.dmg',
    bytes: 42,
    sha256: 'a'.repeat(64),
    acceptance: ''
  };
  expect(() =>
    parseDesktopDownloads({ schemaVersion: 1, downloads: [download, download] }, publisher)
  ).toThrow('invalid_download_catalog');
  const foreign = {
    ...download,
    url: download.url.replace(publisher.origin, 'https://downloads.example.test')
  };
  expect(() =>
    parseDesktopDownloads({ schemaVersion: 1, downloads: [foreign] }, publisher)
  ).toThrow('invalid_download_catalog');
});

it('keeps mobile QR codes usable when the desktop installer catalog fails', async () => {
  const origin = 'https://downloads.example.test';
  const androidApkPath = '/downloads/mobile/android/v1.2.3/KeeCo-1.2.3-android.apk';
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        publisher: {
          origin,
          channel: 'stable',
          mobilePlatforms: ['android', 'ios'],
          androidApkPath
        }
      })
    })
    .mockResolvedValueOnce({ ok: false });
  vi.stubGlobal('fetch', fetcher);
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '应用程序' }));
  const android = await screen.findByRole('menuitem', { name: 'Android' });
  fireEvent.keyDown(android, { key: 'ArrowRight' });
  const code = await screen.findByRole('menuitem', { name: 'Android 下载二维码' });
  expect(code.querySelector('.keeco-qr')).toBeTruthy();
  expect(code.getAttribute('href')).toBe(origin + androidApkPath);
  expect(code.textContent).toBe('');
  expect(document.activeElement).toBe(code);
  fireEvent.keyDown(code, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(android);
  expect(screen.getByRole('menuitem', { name: /iOS.*暂未提供/ }).hasAttribute('disabled')).toBe(
    true
  );
  expect(screen.queryByRole('menuitem', { name: /macOS|Windows|Linux|TestFlight/ })).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('menuitem', { name: '重试' })).toBeTruthy();
});

it('reports a request timeout and can retry without AbortSignal.any or timeout', async () => {
  vi.useFakeTimers();
  class LegacyAbortSignal extends AbortSignal {}
  Object.defineProperties(LegacyAbortSignal, {
    any: { value: undefined },
    timeout: { value: undefined }
  });
  vi.stubGlobal('AbortSignal', LegacyAbortSignal);
  const request = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(
      (_url, options) =>
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true
          })
        )
    )
    .mockResolvedValueOnce(Response.json({ publisher: null }));
  vi.stubGlobal('fetch', request);
  try {
    const view = renderHook(() => useApplicationDownloads());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(view.result.current).toMatchObject({ loading: false, failed: true });
    await act(async () => {
      view.result.current.retry();
    });
    expect(view.result.current).toMatchObject({ loading: false, failed: false });
    expect(request).toHaveBeenCalledTimes(2);
    view.unmount();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('omits management entries on a desktop host even when the backend offers management', async () => {
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  state.user = {
    ...state.user!,
    productSurface: 'application',
    managementAvailable: true,
    roles: ['system_admin']
  };
  vi.mocked(apiRequest).mockResolvedValue({
    scopes: [
      { tenantId: 'local-scope', userId: 'internal-user', roles: ['tenant_admin'] },
      { tenantId: '', userId: 'internal-user', roles: ['system_admin'] }
    ]
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  await screen.findByRole('menu', { name: '应用菜单' });
  expect(screen.queryByRole('menuitem', { name: '控制台' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: '平台管理' })).toBeNull();
  expect(screen.queryByText('读取管理权限')).toBeNull();
  expect(apiRequest).not.toHaveBeenCalled();
});
