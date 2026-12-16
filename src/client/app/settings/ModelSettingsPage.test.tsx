import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import {
  MobileShellActionBar,
  MobileShellProvider,
  MobileShellTopBar
} from '@keeco/components/mobile/MobileShell';
import ModelSettingsPage from './ModelSettingsPage';

const state = vi.hoisted(() => ({
  native: false,
  providers: vi.fn(),
  models: vi.fn(),
  directory: vi.fn(),
  setStatus: vi.fn(),
  usage: vi.fn(() => ({}))
}));
vi.mock('@keeco/shared/api', async (load) => {
  const api = await load<typeof import('@keeco/shared/api')>();
  return {
    ...api,
    selfMaasProvidersApi: {
      ...api.selfMaasProvidersApi,
      discoverModels: vi.fn(async () => ({ data: [{ id: 'second-chat' }] }))
    }
  };
});
beforeEach(() => {
  vi.clearAllMocks();
  state.providers.mockReturnValue({ data: [], isSuccess: true });
  state.models.mockReturnValue({ data: [], isSuccess: true });
  state.directory.mockReturnValue({ isSuccess: true });
});
vi.mock('@keeco/shared/hooks/modelServices', async (load) => ({
  ...(await load<typeof import('@keeco/shared/hooks/modelServices')>()),
  useModelServices: state.directory
}));
vi.mock('@keeco/shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));
vi.mock('@keeco/shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => state.native
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => ({
    isSuccess: true,
    refetch: vi.fn(),
    data: {
      defaultModelId: 'registered',
      effectiveModelId: 'registered',
      available: true,
      displayName: '已授权模型'
    }
  })
}));
vi.mock('@keeco/shared/hooks', async (load) => ({
  ...(await load<typeof import('@keeco/shared/hooks')>()),
  useSelfExecutionModels: () => ({
    data: [{ modelId: 'registered', displayName: '已授权模型', providerName: '本机提供商' }],
    isSuccess: true
  }),
  useSelfMaasProviders: state.providers,
  useSelfMaasModels: state.models,
  useUpdateSelfMaasModel: () => ({ mutateAsync: state.setStatus }),
  useSelfUsage: state.usage
}));

function Location() {
  const location = useLocation();
  return (
    <output aria-label="导航上下文">
      {location.search + ' ' + location.state?.settingsReturnTo}
    </output>
  );
}

function setup(native: boolean, search = '', settingsReturnTo = '/projects') {
  state.native = native;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <App>
        <MemoryRouter
          initialEntries={[{ pathname: '/settings/models', search, state: { settingsReturnTo } }]}
        >
          <MobileShellProvider>
            <MobileShellTopBar title="模型" />
            <ModelSettingsPage />
            <MobileShellActionBar />
            <Location />
          </MobileShellProvider>
        </MemoryRouter>
      </App>
    </QueryClientProvider>
  );
}

function savedConnection() {
  state.providers.mockReturnValue({
    isSuccess: true,
    data: [
      {
        id: 'provider',
        name: '工作服务',
        baseUrl: 'https://api.deepseek.com',
        credentialStatus: 'ok',
        status: 'active'
      }
    ]
  });
  state.models.mockReturnValue({
    isSuccess: true,
    data: [
      {
        id: 'registered',
        providerId: 'provider',
        upstreamModelId: 'chat',
        displayName: '工作模型',
        status: 'enabled',
        nativeProtocols: ['openai.chat'],
        contextLength: 8000
      }
    ]
  });
}

it('opens a supported provider, saved connection and model with working back navigation', () => {
  savedConnection();
  setup(true, '?tab=services', '/market');
  fireEvent.click(screen.getByRole('link', { name: /DeepSeek API/ }));
  expect(screen.getByText('连接方式')).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: /工作服务/ }));
  expect(screen.getByRole('link', { name: /添加模型/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: /工作模型/ }));
  expect(screen.getByText('上游模型 ID')).toBeTruthy();
  expect(screen.getByRole('button', { name: '选择使用' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '删除' })).toBeNull();
  fireEvent.click(screen.getByRole('switch', { name: '工作模型' }));
  expect(state.setStatus).toHaveBeenCalledWith({ id: 'registered', body: { status: 'disabled' } });
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe(
    '?tab=services&provider=provider /market'
  );
});

it('binds a model search result to its id and never falls through to a different model', () => {
  savedConnection();
  setup(true, '?tab=services&q=chat&model=gone', '/market');
  expect(screen.getByText('此模型已不可用')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText('工作模型')).toBeNull();
});

it('retries a failed service directory and keeps connection management reachable', () => {
  const retry = vi.fn();
  state.directory.mockReturnValue({ isError: true, refetch: retry });
  setup(true, '?tab=services', '/market');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '管理连接' }));
  expect(screen.getByText('尚未连接服务')).toBeTruthy();
  expect(screen.queryByText('使用记录')).toBeNull();
});

it('opens the authorized model picker and returns to the compact overview', () => {
  setup(false);
  expect(screen.getByRole('link', { name: '使用记录' }).getAttribute('href')).toBe(
    '/settings/models?tab=history'
  );
  fireEvent.click(screen.getByRole('link', { name: /默认模型.*已授权模型/ }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe('?tab=defaults /projects');
  expect(screen.getByRole('button', { name: '重新验证' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByRole('link', { name: '语音输入' }).getAttribute('href')).toBe(
    '/settings/models?tab=voice'
  );
  expect(screen.getByLabelText('导航上下文').textContent).toBe(' /projects');
});

it('keeps mobile voice settings within the supported host capabilities and returns from model services', async () => {
  setup(true, '?tab=voice', '/market');
  expect(screen.queryByRole('link', { name: /使用记录/ })).toBeNull();
  expect(screen.getByRole('link', { name: /友声/ }).getAttribute('href')).toBe('/files/meetings');
  fireEvent.click(screen.getByRole('link', { name: '管理模型服务' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe('?tab=services /market');
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe('?tab=voice /market');
  fireEvent.click(screen.getByRole('button', { name: /默认语音模型/ }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('link', { name: '管理插件' }).getAttribute('href')).toBe(
    '/settings/capabilities/plugins'
  );
  expect(state.usage).not.toHaveBeenCalled();
});

it('opens the real connection directory without requesting unsupported native usage', () => {
  setup(true);
  expect(screen.queryByRole('link', { name: '使用记录' })).toBeNull();
  expect(screen.getByRole('link', { name: '模型服务' }).getAttribute('href')).toBe(
    '/settings/models?tab=services'
  );
  const add = screen.getAllByRole('button', { name: '添加模型服务' });
  expect(add).toHaveLength(2);
  fireEvent.click(add[1]!);
  expect(screen.getByLabelText('导航上下文').textContent).toBe(
    '?tab=services&connect=directory /projects'
  );
  expect(screen.getByRole('heading', { name: '供应商目录' })).toBeTruthy();
  expect(state.usage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: /自定义服务/ }));
  expect(screen.getByRole('button', { name: '验证并开始使用' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '切换服务商' }));
  expect(screen.getByRole('heading', { name: '供应商目录' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe(' /projects');
});

it('validates the native custom form through the shell action without sending credentials', async () => {
  setup(true, '?tab=services&connect=custom');
  fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
  expect(await screen.findByText('请填写 API 地址')).toBeTruthy();
  expect(screen.getByText('请填写 API Key')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByRole('link', { name: /自定义服务/ })).toBeTruthy();
});

it('keeps editing, model discovery and completion scoped to the selected connection', async () => {
  savedConnection();
  setup(true, '?tab=services&view=connections', '/market');
  fireEvent.click(screen.getByRole('link', { name: /工作服务/ }));
  fireEvent.click(screen.getByRole('link', { name: /编辑连接/ }));
  const edit = within(screen.getByRole('dialog', { name: /编辑连接/ }));
  expect(edit.getByDisplayValue('工作服务')).toBeTruthy();
  fireEvent.change(edit.getByLabelText('服务地址'), {
    target: { value: 'https://new.example.test' }
  });
  expect(await edit.findByText('服务地址已变更，更换连接需要输入新密钥。')).toBeTruthy();
  fireEvent.click(edit.getByRole('button', { name: '保存' }));
  expect(await edit.findByText('请填写 API Key')).toBeTruthy();
  fireEvent.click(edit.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('link', { name: /添加模型/ }));
  const add = within(screen.getByRole('dialog', { name: /添加模型/ }));
  expect(await add.findByText('second-chat')).toBeTruthy();
  fireEvent.click(add.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('link', { name: /工作模型/ }));
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe(
    '?tab=services&provider=provider /market'
  );
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(screen.getByLabelText('导航上下文').textContent).toBe(
    '?tab=services&view=connections /market'
  );
});
