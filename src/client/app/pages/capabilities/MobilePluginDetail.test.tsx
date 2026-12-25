import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { MobileShellProvider, MobileShellTopBar } from '@keeco/components/mobile/MobileShell';
import { PluginAuthorizationList } from '../PluginAuthorizationList';
import { MobilePluginDetail } from './MobilePluginDetail';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' }, status: 'authenticated' })
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn(),
  apiQuery: vi.fn(async () => ({ bindings: [] })),
  apiCommand: vi.fn()
}));
vi.mock('../../plugins/runtime', () => ({ ApplicationSurface: () => null }));

const pkg = {
  packageKey: '@keeco/plugins/projects',
  hostKey: 'projects',
  name: '项目',
  publisher: 'KeeCo',
  digest: 'sha256:' + 'a'.repeat(64),
  originalVersion: '1.2.0',
  packageId: '01900000-0000-7000-8000-000000000007',
  declaredPermissions: [
    {
      id: 'projects.read',
      title: '读取项目',
      description: '查看当前账号的项目',
      hosts: ['web'],
      effect: 'none',
      group: '项目'
    }
  ],
  components: [{ kind: 'bundle-host', id: 'host', name: 'projects' }]
};
const installationId = '01900000-0000-7000-8000-000000000001';
const path = '/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey);
const settings = '/settings/capabilities/plugins';
const prefix = '/api/v1/standard-plugins/';
let installation: { id: string; observedState: string; controlVersion: number };
let approved = false;
let shipped = true;

beforeEach(() => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  installation = { id: installationId, observedState: 'installed_disabled', controlVersion: 3 };
  approved = false;
  shipped = true;
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations')
      return [{ installation, revision: pkg, codeApproved: approved }] as never;
    if (route === prefix + 'packages')
      return { packages: [shipped ? pkg : { ...pkg, hostKey: undefined }] } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  vi.mocked(apiCommand).mockImplementation(async (route) => {
    if (route.endsWith('/code-approval')) approved = true;
    else
      installation = {
        ...installation,
        observedState: route.endsWith('/enable') ? 'active' : 'installed_disabled',
        controlVersion: installation.controlVersion + 1
      };
    return {} as never;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function Page() {
  const location = useLocation();
  return (
    <>
      <output aria-label="location" data-key={location.key}>
        {location.pathname + location.search}
      </output>
      <output aria-label="state">{JSON.stringify(location.state)}</output>
      {location.pathname === settings ? (
        <PluginAuthorizationList />
      ) : location.search.includes('plugin=') ? (
        <MobilePluginDetail key={location.search} />
      ) : null}
    </>
  );
}
function mount(route = path, state: unknown = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const url = new URL(route, 'https://example.test');
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname: url.pathname, search: url.search, state }]}>
          <RouteReturnProvider>
            <MobileShellProvider>
              <MobileShellTopBar title="KeeCo" actions={<button>关闭设置</button>} />
              <Page />
            </MobileShellProvider>
          </RouteReturnProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </ConfigProvider>
  );
  return client;
}

it('does not register a shipped offer until the user confirms its digest', async () => {
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations') return [] as never;
    if (route === prefix + 'packages')
      return { packages: [{ ...pkg, packageId: '', builtin: pkg.hostKey }] } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '安装并启用' }));
  const digest = await screen.findByText(pkg.digest);
  const review = digest.closest('details')!;
  expect(review.open).toBe(false);
  fireEvent.click(review.querySelector('summary')!);
  expect(review.open).toBe(true);
  expect(within(review).getByText(pkg.packageKey)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认启用' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledExactlyOnceWith(prefix + 'builtins/projects/install', {
      digest: pkg.digest
    })
  );
});

it('confirms a disabled replacement against the last removed installation', async () => {
  const offer = {
    ...pkg,
    packageKey: '@keeco/plugins/ios-share',
    hostKey: 'ios-share',
    builtin: 'ios-share',
    reinstallAfter: installationId
  };
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations') return [] as never;
    if (route === prefix + 'packages') return { packages: [offer] } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(offer.packageKey));
  fireEvent.click(await screen.findByRole('button', { name: '安装插件' }));
  const dialog = within(await screen.findByRole('dialog', { name: '安装本机插件？' }));
  expect(dialog.getByText(/重新配置授权/)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: '确认安装' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledExactlyOnceWith(prefix + 'builtins/ios-share/install', {
      digest: offer.digest,
      reinstallAfter: installationId
    })
  );
});

it('reviews and approves one package digest before a separately versioned native enable, then confirms disable', async () => {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '查看权限' }));
  const permissions = await screen.findByRole('dialog', { name: '所需权限' });
  expect(within(permissions).getByText('读取项目')).toBeTruthy();
  expect(within(permissions).getByText('查看当前账号的项目')).toBeTruthy();
  expect(within(permissions).getByText(/适用端.*网页端/)).toBeTruthy();
  expect(within(permissions).queryByRole('switch')).toBeNull();
  fireEvent.click(within(permissions).getByRole('button', { name: '完成' }));
  fireEvent.click(await screen.findByRole('button', { name: '审核代码' }));
  expect(await screen.findByText(pkg.digest)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '批准此版本' }));
  const toggle = await screen.findByRole('switch');
  expect(apiCommand).toHaveBeenCalledTimes(1);
  expect(apiCommand).toHaveBeenLastCalledWith(
    prefix + 'packages/' + pkg.packageId + '/code-approval',
    { digest: pkg.digest, approved: true }
  );
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
  fireEvent.click(toggle);
  expect(await screen.findByRole('link', { name: /查看.*项目/ })).toBeTruthy();
  expect(apiCommand).toHaveBeenLastCalledWith(
    prefix + 'installations/' + installationId + '/enable',
    { expectedControlVersion: 3 }
  );
  fireEvent.click(screen.getByRole('switch'));
  expect(apiCommand).toHaveBeenCalledTimes(2);
  fireEvent.click(await screen.findByRole('button', { name: '确认停用' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenLastCalledWith(
      prefix + 'installations/' + installationId + '/disable',
      { expectedControlVersion: 4 }
    )
  );
  expect(await screen.findByText('已停用')).toBeTruthy();
  expect(screen.queryByText(/卸载|删除插件/)).toBeNull();
  expect(vi.mocked(apiGet).mock.calls.every(([route]) => route.startsWith(prefix))).toBe(true);
});

it('shows the selected release without authorizing it and keeps the detail open on dismissal', async () => {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '查看版本' }));
  const dialog = await screen.findByRole('dialog', { name: '版本信息' });
  expect(within(dialog).getByText(pkg.packageKey)).toBeTruthy();
  expect(within(dialog).getByText(pkg.digest)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('button', { name: '审核代码' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('enters settings for the exact installed release and returns to the filtered market', async () => {
  const settingsReturnTo = '/market/plugins?view=installed&q=todo';
  mount(settings, { settingsReturnTo });
  expect(await screen.findByRole('heading', { name: '管理插件' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '关闭设置' })).toBeNull();
  const link = await screen.findByRole('link', { name: /查看.*详情/ });
  expect(link.getAttribute('href')).toContain('installation=' + installationId);
  const key = screen.getByLabelText('location').dataset.key;
  fireEvent.click(link);
  fireEvent.click(await screen.findByRole('button', { name: '完成' }));
  expect(screen.getByLabelText('location').dataset.key).toBe(key);
  expect(screen.getByLabelText('location').textContent).toBe(settings);
  expect(screen.getByLabelText('state').textContent).toContain('settingsReturnTo');
  fireEvent.click(await screen.findByRole('button', { name: '返回能力入口' }));
  expect(screen.getByLabelText('location').textContent).toBe(settingsReturnTo);
  expect(apiCommand).not.toHaveBeenCalled();
});
it.each(['/market', '/market/plugins', '/settings/capabilities/skills'])(
  'restores the filtered origin and focus under %s',
  async (pathname) => {
    const marketReturnTo = {
      pathname,
      search: '?q=todo',
      state: { focusCapability: 'projects' }
    };
    mount(path, { marketReturnTo });
    fireEvent.click(await screen.findByRole('link', { name: '管理' }));
    fireEvent.click(await screen.findByRole('button', { name: '返回插件详情' }));
    fireEvent.click(await screen.findByRole('button', { name: '返回目录' }));
    expect(screen.getByLabelText('location').textContent).toBe(pathname + '?q=todo');
    expect(screen.getByLabelText('state').textContent).toContain('focusCapability');
  }
);
it('rejects wrong installation pins and unsafe return destinations', async () => {
  mount(path + '&installation=other', { marketReturnTo: { pathname: '/settings/other' } });
  expect(await screen.findByText('此项已变更或不可用')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByLabelText('location').textContent).toBe('/market/plugins');
  expect(apiCommand).not.toHaveBeenCalled();
});
it('does not approve a stored revision the current mobile host no longer ships', async () => {
  shipped = false;
  mount();
  expect(await screen.findByText('不可用')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText('审核代码')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});
it('withdraws controls when an installation disappears or a refresh fails', async () => {
  approved = true;
  const client = mount();
  expect(await screen.findByRole('switch')).toBeTruthy();
  installation = { ...installation, observedState: 'tombstoned' };
  await client.invalidateQueries({ queryKey: ['plugin-installations'] });
  expect(await screen.findByText('此版本未安装在本机。')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  vi.mocked(apiGet).mockRejectedValue(new Error('gone'));
  await client.invalidateQueries({ queryKey: ['plugin-installations'] });
  expect(await screen.findByText('无法读取目录')).toBeTruthy();
  expect(screen.queryByText('此版本未安装在本机。')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('reviews the full device plugin name separately from the install action and OS permissions', async () => {
  const hostKey = 'android-bluetooth-le';
  const name = 'Android 蓝牙设备电量';
  const offer = {
    ...pkg,
    packageId: '',
    packageKey: '@keeco/plugins/' + hostKey,
    name,
    hostKey,
    builtin: hostKey,
    declaredCapabilities: [{ permissions: [{ resourceType: 'device', action: 'ble.status' }] }]
  };
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations') return [] as never;
    if (route === prefix + 'packages') return { packages: [offer] } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(offer.packageKey));
  fireEvent.click(await screen.findByRole('button', { name: '安装并启用' }));
  const sheet = within(await screen.findByRole('dialog', { name: '安装并启用插件？' }));
  expect(sheet.getByText(name)).toBeTruthy();
  expect(sheet.getByText('启用插件不会自动授予系统权限。')).toBeTruthy();
  expect(sheet.getByText(offer.digest)).toBeTruthy();
  fireEvent.click(sheet.getByRole('button', { name: '取消' }));
  expect(apiCommand).not.toHaveBeenCalled();
});

it.each([
  ['ios-calendar', '@keeco/plugins/calendar'],
  ['android-sms', '@keeco/bundle-sms'],
  ['ios-scheduled-notifications', '@keeco/plugins/alarms'],
  ['android-contacts', '@keeco/bundle-contacts'],
  ['ios-photos', '@keeco/photos']
])('keeps old install IDs and settings out of the %s replacement link', async (hostKey, old) => {
  const offer = {
    ...pkg,
    packageId: '',
    packageKey: '@keeco/plugins/' + hostKey,
    hostKey,
    builtin: hostKey
  };
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations') return [] as never;
    if (route === prefix + 'packages') return { packages: [offer] } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  mount(
    '/market/plugins?plugin=' +
      encodeURIComponent(old) +
      '&installation=old&digest=old&panel=settings'
  );
  const link = await screen.findByRole('link', { name: '查看本机插件' });
  expect(link.getAttribute('href')).toBe(
    '/market/plugins?plugin=' + encodeURIComponent(offer.packageKey)
  );
  fireEvent.click(link);
  const install = await screen.findByRole('button', { name: '安装插件' });
  await waitFor(() => expect(install.hasAttribute('disabled')).toBe(false));
  fireEvent.click(install);
  const sheet = within(await screen.findByRole('dialog', { name: '安装本机插件？' }));
  expect(sheet.getByText(/请先审核再启用/)).toBeTruthy();
  expect(sheet.getByText(offer.digest)).toBeTruthy();
  fireEvent.click(sheet.getByRole('button', { name: '取消' }));
  expect(apiCommand).not.toHaveBeenCalled();
});

it('only links to matching built-in system actions and keeps a stale installation out of the selection', async () => {
  const packages = [
    ['ios-dial', 'iOS 拨号'],
    ['ios-mail', 'iOS 邮件'],
    ['ios-photos', 'iOS 相册'],
    ['ios-browser', '冒名插件']
  ].map(([key, name]) => ({
    ...pkg,
    name,
    packageId: '',
    hostKey: key,
    builtin: key,
    packageKey: key === 'ios-browser' ? 'manual/browser' : '@keeco/plugins/' + key
  }));
  vi.mocked(apiGet).mockImplementation(async (route) => {
    if (route === prefix + 'installations') return [] as never;
    if (route === prefix + 'packages') return { packages } as never;
    if (route === prefix + 'capabilities') return { catalog: true, import: false } as never;
    throw new Error(route);
  });
  mount(
    '/market/plugins?plugin=%40keeco%2Fbundle-device-actions&installation=old&digest=old&panel=settings'
  );
  const mail = await screen.findByRole('link', { name: /iOS 邮件/ });
  expect(mail.getAttribute('href')).toBe('/market/plugins?plugin=%40keeco%2Fplugins%2Fios-mail');
  expect(screen.getByRole('link', { name: /iOS 拨号/ })).toBeTruthy();
  expect(screen.queryByText('iOS 相册')).toBeNull();
  expect(screen.queryByText('冒名插件')).toBeNull();
  fireEvent.click(mail);
  expect(await screen.findByRole('button', { name: '安装插件' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});
