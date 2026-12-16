import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { apiRequest } from '@keeco/shared/api/client';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';
import { useScopedPluginCatalog } from './catalog/scopedPlugins';
import { ConsoleInstallations } from './catalog/ConsoleInstallations';

vi.mock('@keeco/shared/api/client', () => ({ apiRequest: vi.fn() }));

const enterprise = { tenantId: 'design', name: '设计团队', installed: true, revision: 3 };
const session = '/api/v1/auth/management-session';
const offer = {
  key: 'tenant-console',
  packageKey: '@keeco/plugins/tenant-console',
  name: { 'zh-CN': '租户控制台' },
  installationScope: 'enterprise',
  version: '0.1.0',
  digest: 'signed',
  platformState: 'active'
};
const status = {
  scopes: [enterprise, { tenantId: 'other', name: '其他团队' }],
  consoleInstallations: [enterprise],
  consolePlugins: [offer]
};

function Detail({ packageKey }: { packageKey: string }) {
  const catalog = useScopedPluginCatalog(true);
  return (
    <ScopedCatalogContext.Provider value={catalog}>
      <ConsoleInstallations packageKey={packageKey} />
    </ScopedCatalogContext.Provider>
  );
}

function show(packageKey = offer.packageKey) {
  const auth = {
    user: { accountId: 'account', productSurface: 'web', managementAvailable: true }
  } as AuthContextValue;
  render(
    <AuthContext.Provider value={auth}>
      <Detail packageKey={packageKey} />
    </AuthContext.Provider>
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('removes only the confirmed enterprise and refreshes its available entries', async () => {
  vi.mocked(apiRequest)
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ active: enterprise })
    .mockResolvedValueOnce({})
    .mockResolvedValue({
      ...status,
      scopes: status.scopes.slice(1),
      consoleInstallations: [{ ...enterprise, installed: false, revision: 4 }]
    });
  show();
  const design = within(await screen.findByRole('group', { name: enterprise.name }));
  const other = within(screen.getByRole('group', { name: '其他团队' }));
  expect(other.queryByRole('button')).toBeNull();
  expect(design.getByRole('link').getAttribute('href')).toBe('/console?tid=design');
  fireEvent.click(design.getByRole('button', { name: '卸载' }));
  const confirm = await screen.findByRole('dialog', { name: '卸载「设计团队」的控制台插件？' });
  expect(apiRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(within(confirm).getByRole('button', { name: /卸\s*载/ }));
  await design.findByRole('button', { name: '安装' });
  expect(design.queryByRole('link')).toBeNull();
  expect(other.getByRole('link').getAttribute('href')).toBe('/console?tid=other');
  expect(vi.mocked(apiRequest).mock.calls.slice(1, 3)).toMatchObject([
    [session, { method: 'POST', body: { tenantId: 'design', purpose: 'console-installation' } }],
    [
      session + '/tenant-console',
      { method: 'POST', body: { tenantId: 'design', installed: false, expectedRevision: 3 } }
    ]
  ]);
});

it('does not change an installation with a grant for another enterprise', async () => {
  vi.mocked(apiRequest)
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ active: { tenantId: 'other' } })
    .mockResolvedValue(status);
  show();
  fireEvent.click(await screen.findByRole('button', { name: '卸载' }));
  const confirm = await screen.findByRole('dialog');
  fireEvent.click(within(confirm).getByRole('button', { name: /卸\s*载/ }));
  expect((await screen.findByRole('alert')).textContent).toContain(enterprise.name);
  expect(vi.mocked(apiRequest).mock.calls.every(([path]) => path === session)).toBe(true);
});

it('upgrades only the deployment to the selected digest and preserves the tenant installation', async () => {
  const platform = {
    tenantId: '',
    name: '平台',
    installed: true,
    revision: 7,
    version: '0.1.0',
    upgradeAvailable: true
  };
  const release = {
    ...offer,
    key: 'platform-console',
    packageKey: '@keeco/plugins/platform-console',
    installationScope: 'deployment',
    version: '0.2.0',
    digest: 'next'
  };
  const initial = {
    scopes: [platform, enterprise],
    consoleInstallations: [enterprise, platform],
    consolePlugins: [offer, release]
  };
  vi.mocked(apiRequest)
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ active: { tenantId: '' } })
    .mockResolvedValueOnce({})
    .mockResolvedValue({
      ...initial,
      consoleInstallations: [
        enterprise,
        {
          ...platform,
          version: release.version,
          revision: 8,
          digest: release.digest,
          upgradeAvailable: false
        }
      ]
    });
  show(release.packageKey);
  const upgrade = await screen.findByRole('button', { name: '升级到 0.2.0' });
  expect(screen.queryByRole('group', { name: enterprise.name })).toBeNull();
  fireEvent.click(upgrade);
  const confirm = within(await screen.findByRole('dialog'));
  expect(confirm.getByText(/0.1.0 → 0.2.0/)).toBeTruthy();
  expect(apiRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(confirm.getByRole('button', { name: '确认升级' }));
  expect(await screen.findByText('已安装 0.2.0')).toBeTruthy();
  expect(vi.mocked(apiRequest).mock.calls.slice(1, 3)).toMatchObject([
    [session, { method: 'POST', body: { tenantId: '', purpose: 'console-installation' } }],
    [
      session + '/platform-console',
      {
        method: 'POST',
        body: { tenantId: '', installed: true, expectedRevision: 7, digest: 'next' }
      }
    ]
  ]);
});

it('allows removal of a missing signed release without offering to open or install it', async () => {
  vi.mocked(apiRequest).mockResolvedValue({
    scopes: [],
    consolePlugins: [],
    consoleInstallations: [{ ...enterprise, version: '0.1.0', unavailable: true }]
  });
  show();
  const row = within(await screen.findByRole('group', { name: enterprise.name }));
  expect(row.getByText('版本不可用 0.1.0')).toBeTruthy();
  expect(row.queryByRole('link')).toBeNull();
  expect(row.queryByRole('button', { name: '安装' })).toBeNull();
  fireEvent.click(row.getByRole('button', { name: '卸载' }));
  const confirm = within(await screen.findByRole('dialog'));
  fireEvent.click(confirm.getByRole('button', { name: /取\s*消/ }));
  expect(apiRequest).toHaveBeenCalledTimes(1);
});

it('shows ownership and keeps a personal installation cancellable before issuing credentials', async () => {
  vi.mocked(apiRequest).mockResolvedValue({
    scopes: [],
    consolePlugins: [{ ...offer, platformState: 'not-installed' }],
    consoleInstallations: [
      { ...enterprise, name: '我的工作区', kind: 'personal', installed: false }
    ]
  });
  show();
  const scope = within(await screen.findByRole('group', { name: '我的工作区' }));
  expect(scope.getByText('个人空间')).toBeTruthy();
  fireEvent.click(scope.getByRole('button', { name: '安装' }));
  const confirm = within(await screen.findByRole('dialog'));
  expect(confirm.getByText(/仅安装到你的个人空间/)).toBeTruthy();
  fireEvent.click(confirm.getByRole('button', { name: /取\s*消/ }));
  expect(apiRequest).toHaveBeenCalledTimes(1);
});
