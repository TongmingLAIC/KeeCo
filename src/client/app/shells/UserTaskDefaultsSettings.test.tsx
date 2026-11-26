import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UserTaskDefaultsSettingsPage } from './UserTaskDefaultsSettings';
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
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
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
  expect(screen.queryByText('正在读取决策设置…')).toBeNull();
  expect(screen.queryByText('决策设置暂不可用')).toBeNull();
});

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
