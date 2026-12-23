import * as mobileDevice from '@keeco/shared/api/mobileDevice';
import type { MobileNativeRequestEnvelope } from '@keeco/contracts/mobile-native-bridge';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UserTaskDefaultsSettingsPage } from './UserTaskDefaultsSettings';
import { ClientUpdateProvider } from '../components/ClientUpdates';
import { AppFrameProvider } from './AppFrame';
import { DesktopWindowProvider } from '@keeco/components/advanced/DesktopWindowContext';
import { readDocumentOperationMode } from '@keeco/shared/systemAppearance/documentOperationMode';
import {
  defaultUserTaskDefaults,
  readUserTaskDefaults,
  writeUserTaskDefaults
} from '../pages/userTaskDefaults';

const { persist } = vi.hoisted(() => ({ persist: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'settings-fixture', accountId: 'settings-fixture' },
    logout: vi.fn()
  })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('../../shared/auth/useCurrentUser', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'settings-fixture', accountId: 'settings-fixture' },
    logout: vi.fn()
  })
}));
vi.mock('@keeco/shared/hooks', () => ({
  useUserTaskDefaultsQuery: () => ({ data: undefined }),
  useSelfExecutionModels: () => ({ data: [] }),
  useUpdateUserTaskDefaults: () => ({ mutate: persist })
}));
vi.mock('../sitePreferences', () => ({
  useAppSitePreferences: () => ({ themeMode: 'light', resolvedThemeMode: 'light' })
}));
beforeEach(() => {
  persist.mockReset();
  writeUserTaskDefaults(defaultUserTaskDefaults);
});
afterEach(() => {
  cleanup();
  localStorage.removeItem('keeco.document-operation-mode.v1:settings-fixture');
  vi.unstubAllGlobals();
  writeUserTaskDefaults(defaultUserTaskDefaults);
});

function renderSettings(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ClientUpdateProvider>{ui}</ClientUpdateProvider>
    </QueryClientProvider>
  );
}

it('saves document handling for the signed-in user and restores it when settings reopen', async () => {
  const view = () => (
    <MemoryRouter initialEntries={['/settings?section=preferences']}>
      <UserTaskDefaultsSettingsPage />
    </MemoryRouter>
  );
  const first = renderSettings(view());
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '文档操作方式' }));
  fireEvent.click(
    await screen.findByText('仅分析', { selector: '.ant-select-item-option-content' })
  );
  expect(readDocumentOperationMode('settings-fixture')).toBe('analyze');
  first.unmount();
  renderSettings(view());
  expect(screen.getByText('AI 仅分析引用内容，不修改文档。')).toBeTruthy();
});

it('keeps native general preferences separate from model settings', () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  renderSettings(
    <MemoryRouter initialEntries={['/settings']}>
      <UserTaskDefaultsSettingsPage />
    </MemoryRouter>
  );
  expect(screen.queryByRole('combobox', { name: '默认模型' })).toBeNull();
  expect(screen.getByRole('combobox', { name: '界面语言' })).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: '首页布局' })).toBeNull();
  expect(screen.queryByRole('region', { name: '语音输入' })).toBeNull();
  expect(screen.queryByRole('region', { name: '性能与存储' })).toBeNull();
});

it.each([true, false])(
  'keeps version information and gates browser help, native %s',
  async (native) => {
    if (native) {
      vi.stubGlobal('__keecoNativeBridge', {
        request: async ({ operation, protocol, key }: MobileNativeRequestEnvelope) => ({
          kind: 'result',
          protocol,
          key,
          result:
            operation === 'host.describe'
              ? { protocol, capabilities: { verified_mobile_runtime: true } }
              : {
                  data: {
                    platform: 'ios',
                    channel: 'beta',
                    currentVersion: '0.6.1',
                    currentBuild: 61,
                    phase: 'current'
                  }
                }
        })
      });
    }
    renderSettings(
      <MemoryRouter initialEntries={['/settings?section=about']}>
        <UserTaskDefaultsSettingsPage section="about" />
      </MemoryRouter>
    );
    const about = within(screen.getByRole('region', { name: '关于 KeeCo' }));
    if (native) expect(await about.findByText('当前版本 0.6.1 (61)')).toBeTruthy();
    else expect(about.getByText(/^版本(?: |信息暂不可用)/)).toBeTruthy();
    for (const name of ['产品文档', '更新记录'])
      expect(Boolean(screen.queryByRole('link', { name }))).toBe(!native);
  }
);

it('loads release history on demand and offers only verified downloads from the configured publisher', async () => {
  const origin = 'https://publisher.example';
  const url = origin + '/downloads/desktop/v1.2.0/KeeCo-1.2.0-win-x64.exe';
  const history = (href: string) =>
    Response.json({
      schemaVersion: 1,
      channel: 'stable',
      records: [
        {
          publishedAt: '2026-12-01T00:00:00Z',
          version: '1.2.0',
          notes: '更新说明示例',
          downloads: [{ platform: 'win32', format: 'exe', arch: 'x64', url: href }]
        }
      ]
    });
  const publisher = () => Response.json({ publisher: { origin, channel: 'stable' } });
  const get = vi
    .fn()
    .mockResolvedValueOnce(publisher())
    .mockResolvedValueOnce(history('https://other.example/app.exe'))
    .mockResolvedValueOnce(publisher())
    .mockResolvedValueOnce(history(url));
  vi.stubGlobal('fetch', get);
  renderSettings(
    <MemoryRouter>
      <UserTaskDefaultsSettingsPage section="about" />
    </MemoryRouter>
  );
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '版本历史与下载' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByText('无法读取版本历史。')).toBeTruthy();
  expect(dialog.queryByRole('link', { name: /Windows/ })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '重试' }));
  expect(await dialog.findByText('更新说明示例')).toBeTruthy();
  expect(dialog.getByRole('link', { name: /Windows/ }).getAttribute('href')).toBe(url);
  expect(get).toHaveBeenCalledWith(
    origin + '/downloads/desktop/channels/stable/history.json',
    expect.objectContaining({ credentials: 'omit' })
  );
});

it.each(['opened', 'cancelled', 'failed'] as const)(
  'handles a native documentation request that was %s',
  async (status) => {
    const open = vi.spyOn(mobileDevice, 'performMobileDeviceAction');
    if (status === 'failed') open.mockRejectedValueOnce(new Error('device_busy'));
    else open.mockResolvedValueOnce({ status });
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {}
    }));
    renderSettings(
      <MemoryRouter initialEntries={['/settings?section=about']}>
        <UserTaskDefaultsSettingsPage section="about" />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: /更新记录/ }));
    const url = 'https://keeco.ac.cn/docs/app/changelog';
    expect(open).toHaveBeenCalledWith('browser.open', { url }, expect.any(AbortSignal));
    open.mockRestore();
    if (status === 'cancelled') {
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      return;
    }
    const help = within(await screen.findByRole('dialog'));
    if (status === 'opened') expect(await help.findByText(/已请求在浏览器中打开/)).toBeTruthy();
    else {
      expect(await help.findByText(url)).toBeTruthy();
      expect(help.getByRole('button', { name: /复制地址/ })).toBeTruthy();
    }
  }
);

async function choosePermission(label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '执行权限' }));
  fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }));
}

it('shows one settings page without category navigation in the unified shell', () => {
  renderSettings(
    <MemoryRouter initialEntries={['/settings?section=preferences']}>
      <ComponentsProvider>
        <App>
          <DesktopWindowProvider
            value={{
              embedded: true,
              navigationProvided: true,
              setCloseWarning: () => {},
              preservesDestination: () => true
            }}
          >
            <AppFrameProvider>
              <UserTaskDefaultsSettingsPage />
            </AppFrameProvider>
          </DesktopWindowProvider>
        </App>
      </ComponentsProvider>
    </MemoryRouter>
  );
  expect(screen.queryByRole('navigation', { name: '设置分类' })).toBeNull();
  expect(screen.getByRole('combobox', { name: '执行权限' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: '语音输入' })).toBeNull();
  expect(screen.getByRole('region', { name: '性能与存储' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: '账号与安全' })).toBeNull();
  expect(screen.queryByRole('link', { name: '下载应用' })).toBeNull();
  expect(screen.getAllByRole('region', { name: '关于 KeeCo' }).length).toBeGreaterThan(0);
});

it('requires acknowledgment before saving full access as the default', async () => {
  renderSettings(
    <MemoryRouter initialEntries={['/settings?section=preferences']}>
      <ComponentsProvider theme={{ token: { motion: false } }}>
        <App>
          <UserTaskDefaultsSettingsPage />
        </App>
      </ComponentsProvider>
    </MemoryRouter>
  );
  await choosePermission('完全访问');
  const dialog = await screen.findByRole('dialog', { name: '启用完全访问权限' });
  expect(persist).not.toHaveBeenCalled();
  expect(readUserTaskDefaults().permission).toBe(defaultUserTaskDefaults.permission);
  expect(
    (within(dialog).getByRole('button', { name: '启用完全访问' }) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(readUserTaskDefaults().permission).toBe(defaultUserTaskDefaults.permission);
  await choosePermission('完全访问');
  fireEvent.click(
    await screen.findByRole('checkbox', { name: '我了解减少操作前的确认可能带来的风险。' })
  );
  fireEvent.click(screen.getByRole('button', { name: '启用完全访问' }));
  await waitFor(() => expect(readUserTaskDefaults().permission).toBe('full_access'));
  expect(persist).not.toHaveBeenCalled();
});

vi.mock('../../shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => ({
    data: {
      defaultModelId: 'auto',
      effectiveModelId: 'default-model',
      displayName: 'Default',
      available: true
    },
    label: 'Default · 默认',
    save: { mutate: vi.fn() }
  })
}));
