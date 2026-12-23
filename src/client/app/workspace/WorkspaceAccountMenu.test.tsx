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
  vi.stubGlobal('fetch', async () => Response.json({ publisher: null }));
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
  vi.mocked(apiRequest).mockClear();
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
      .mockResolvedValue({ status: 404 })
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
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
    expect(screen.queryByRole('menuitem', { name: '应用程序' })).toBeNull();
    const apps = await screen.findByRole('menuitem', { name: '应用程序' });
    fireEvent.mouseEnter(apps);
    const installer = await screen.findByRole('menuitem', { name: '下载 macOS Apple 芯片' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/public/v1/download-publisher',
      `${origin}/downloads/desktop/channels/${channel}/downloads.json`,
      `${origin}/downloads/desktop/channels/${channel}/linux.json`,
      `${origin}/downloads/mobile/channels/${channel}/android.json`,
      `${origin}/downloads/mobile/channels/${channel}/ios.json`
    ]);
    expect(installer.getAttribute('href')).toBe(url);
    expect(installer.hasAttribute('download')).toBe(true);
    expect(installer.hasAttribute('aria-haspopup')).toBe(false);
    expect(screen.queryByRole('menuitem', { name: /Windows|Linux/ })).toBeNull();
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
    for (const name of ['iOS', 'Android']) {
      const platform = await screen.findByRole('menuitem', { name });
      platform.focus();
      fireEvent.keyDown(platform, { key: 'Enter' });
      const back = await screen.findByRole('button', { name: '返回应用程序' });
      expect(document.activeElement).toBe(back);
      fireEvent.click(back);
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name }));
    }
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
  const pkg = { url: download.url.replace('.dmg', '.pkg'), bytes: 10, sha256: 'b'.repeat(64) };
  const withPkg = (url: string) =>
    parseDesktopDownloads(
      { schemaVersion: 1, downloads: [{ ...download, pkg: { ...pkg, url } }] },
      publisher
    );
  expect(withPkg(pkg.url).map((item) => [item.format, item.url])).toEqual([
    ['DMG', download.url],
    ['PKG', pkg.url]
  ]);
  expect(() => withPkg(foreign.url.replace('.dmg', '.pkg'))).toThrow('invalid_download_catalog');
  expect(() =>
    parseDesktopDownloads({ schemaVersion: 1, downloads: [foreign] }, publisher)
  ).toThrow('invalid_download_catalog');
});

it('hides downloads after a failure and shows only the available QR code on reopening', async () => {
  const origin = 'https://downloads.example.test';
  const androidApkPath = '/downloads/mobile/android/v1.2.3/KeeCo-1.2.3-android.apk';
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ publisher: { origin, channel: 'stable' } }))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce({ status: 404 })
    .mockResolvedValueOnce(
      Response.json({
        publisher: {
          origin,
          channel: 'stable',
          mobilePlatforms: ['android', 'ios'],
          androidApkPath
        }
      })
    )
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValue({ status: 404 });
  vi.stubGlobal('fetch', fetcher);
  show();
  const trigger = screen.getByRole('button', { name: '应用菜单' });
  fireEvent.click(trigger);
  const menu = await screen.findByRole('menu', { name: '应用菜单' });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('menuitem', { name: '应用程序' })).toBeNull();
  fireEvent.keyDown(menu, { key: 'Escape' });
  fireEvent.click(trigger);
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
  expect(screen.queryByRole('menuitem', { name: /macOS|Windows|Linux|iOS|重试/ })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(8);
});

it('aborts pending requests on timeout and close without AbortSignal.any or timeout', async () => {
  vi.useFakeTimers();
  class LegacyAbortSignal extends AbortSignal {}
  Object.defineProperties(LegacyAbortSignal, {
    any: { value: undefined },
    timeout: { value: undefined }
  });
  vi.stubGlobal('AbortSignal', LegacyAbortSignal);
  const request = vi.fn<typeof fetch>().mockImplementation(
    (_url, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true
        })
      )
  );
  vi.stubGlobal('fetch', request);
  try {
    const view = renderHook((enabled: boolean) => useApplicationDownloads(enabled), {
      initialProps: true
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(view.result.current).toBeNull();
    view.rerender(false);
    view.rerender(true);
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    view.rerender(false);
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps management actions out of the account menu for an authorized user', async () => {
  state.user = {
    ...state.user!,
    productSurface: 'application',
    managementAvailable: true,
    roles: ['system_admin']
  };
  show();
  fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
  await screen.findByRole('menu', { name: '应用菜单' });
  expect(screen.queryByRole('menuitem', { name: '控制台' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: '平台管理' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: '控制台插件' })).toBeNull();
  expect(apiRequest).not.toHaveBeenCalled();
});

it('prefers the published mobile versions over fallback links', async () => {
  const origin = 'https://downloads.example.test';
  const path = '/downloads/mobile/android/v1.2.4/KeeCo-1.2.4-android-production.apk';
  const url = 'https://apps.apple.com/cn/app/keeco/id123456789';
  const common = { schemaVersion: 1, channel: 'stable', version: '1.2.4', build: 14 };
  const fetcher = vi.fn(async (input: string) => {
    if (input === '/api/public/v1/download-publisher')
      return Response.json({
        publisher: {
          origin,
          channel: 'stable',
          mobilePlatforms: ['android', 'ios'],
          androidApkPath: '/downloads/mobile/android/v1.2.3/previous.apk'
        }
      });
    if (input.endsWith('/android.json'))
      return Response.json({
        ...common,
        platform: 'android',
        bytes: 2000,
        sha256: 'c'.repeat(64),
        path
      });
    if (input.endsWith('/ios.json')) return Response.json({ ...common, platform: 'ios', url });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  const { result } = renderHook(() => useApplicationDownloads());
  await waitFor(() =>
    expect(result.current).toEqual({ downloads: [], mobile: { android: origin + path, ios: url } })
  );
});
