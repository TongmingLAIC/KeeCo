import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsCenter, SettingsProfileLayout } from './SettingsCenter';
import { ResourcesCenter } from '../workspace/ResourcesCenter';
import { MemoryWorkspaceSurface } from '@keeco/plugins/memory/client/marketRoute';
import { i18n } from '@keeco/shared/i18n';
import { settingsGroups } from './settingsNavigation';
import { createApplicationUI } from '../plugins/runtime';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';

const state = vi.hoisted(() => ({
  text: '',
  save: vi.fn(),
  mode: 'cloud',
  compact: false,
  native: false,
  deviceId: '0194b125-d88f-7cf5-a8b1-0ece3c811845',
  status: 'authenticated',
  connection: vi.fn()
}));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => state.compact
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user:
      state.status === 'authenticated'
        ? state.mode === 'local'
          ? { kind: 'local-owner', ownerId: 'owner', deviceName: '我的手机', name: '' }
          : { kind: 'account', accountId: 'owner', name: 'Web 用户' }
        : null,
    status: state.status
  })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('../../shared/hooks/useAccountConnection', () => ({
  useAccountConnection: state.connection
}));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => state.native
}));
vi.mock('@keeco/shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => ({
    isSuccess: true,
    data: { available: true, displayName: '本机测试模型' }
  })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({
  useAgentCatalog: () => ({
    isSuccess: true,
    data: [{ executionAvailable: true }, { executionAvailable: false }]
  })
}));
vi.mock('../pages/usePluginCatalog', () => ({
  usePluginCatalog: () => ({
    isSuccess: true,
    data: {
      packages: [
        {
          packageId: 'pkg',
          packageKey: 'keeco.test',
          digest: 'release',
          components: [{ id: 'notes', kind: 'agent-skill', name: 'notes' }]
        }
      ],
      offers: [],
      installations: [
        {
          installation: { id: 'test', observedState: 'active' },
          revision: {
            packageKey: 'keeco.test',
            packageId: 'pkg',
            digest: 'release',
            components: [{ id: 'notes', kind: 'agent-skill', name: 'notes' }]
          }
        },
        {
          installation: { id: 'retired', observedState: 'installed_disabled' },
          revision: {
            packageId: 'old',
            packageKey: 'no-longer-shipped',
            digest: 'gone',
            components: []
          }
        }
      ]
    }
  })
}));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => ({
    enabled: true,
    data: {
      groups: [{ deviceId: state.deviceId, label: '办公电脑', state: 'available', sessions: [] }]
    }
  })
}));
vi.mock('@keeco/plugins/memory/client/api/scopedMemory', () => ({
  scopedMemoryApi: {
    scopes: async () => [{ kind: 'personal', id: 'owner', label: '个人记忆', writable: true }],
    read: async () => ({ memory: { text: state.text }, enabled: true, private: true, revision: 1 }),
    save: async (input: { memory: { text: string } }) => {
      state.save(input);
      state.text = input.memory.text;
      return { revision: 2, replayed: false };
    }
  }
}));
let memoryRuntime: ReturnType<typeof createApplicationUI>;
beforeEach(async () => {
  state.text = '';
  state.mode = 'cloud';
  state.compact = false;
  state.native = false;
  state.status = 'authenticated';
  state.connection.mockReset();
  state.save.mockReset();
  memoryRuntime = createApplicationUI({
    bindings: [
      { pluginKey: 'keeco.memory', version: '0.1.0', active: true, generation: 'settings-test' }
    ]
  });
  await memoryRuntime.ready;
});
afterEach(async () => {
  cleanup();
  await memoryRuntime.dispose();
});

it.each([
  '/market/plugins',
  '/market/plugin',
  '/market/skills',
  '/market/skill',
  '/market/agents',
  '/market/models',
  '/market/workflows',
  '/authorizations'
])('opens %s without the settings frame', (path) => {
  setup(path);
  expect(screen.queryByRole('navigation', { name: '设置分类' })).toBeNull();
  expect(screen.getByLabelText('当前分类地址').textContent).toBe(path);
});

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="当前分类地址">{location.pathname + location.search}</output>;
}

function setup(initial = '/memory/personal', settingsReturnTo?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ComponentsProvider theme={{ token: { motion: false } }}>
        <App>
          <MemoryRouter
            initialEntries={[
              settingsReturnTo ? { pathname: initial, state: { settingsReturnTo } } : initial
            ]}
          >
            <SettingsCenter>
              <Routes>
                <Route
                  path="/memory/personal"
                  element={
                    <UISurfaceProvider value={memoryRuntime.registry}>
                      <ResourcesCenter>
                        <MemoryWorkspaceSurface />
                      </ResourcesCenter>
                    </UISurfaceProvider>
                  }
                />
                <Route
                  path="/settings"
                  element={
                    <>
                      <input aria-label="设置草稿" />
                      <LocationProbe />
                    </>
                  }
                />
                <Route path="*" element={<LocationProbe />} />
              </Routes>
            </SettingsCenter>
          </MemoryRouter>
        </App>
      </ComponentsProvider>
    </QueryClientProvider>
  );
}

it('edits memory in resources and reads the saved value after remount', async () => {
  const view = setup();
  fireEvent.click(await screen.findByRole('link', { name: '个人记忆' }));
  fireEvent.click(await screen.findByRole('button', { name: '添加记忆' }));
  const dialog = await screen.findByRole('dialog', { name: '添加个人记忆' });
  fireEvent.change(within(dialog).getByRole('textbox', { name: '记忆正文' }), {
    target: { value: '保留的长期偏好' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: 'personal', id: 'owner' },
        memory: { text: '保留的长期偏好' },
        enabled: true,
        private: true
      })
    )
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('保留的长期偏好', { selector: 'p' })).toBeTruthy();
  view.unmount();
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '个人记忆' }));
  expect(await screen.findByText('保留的长期偏好', { selector: 'p' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '记忆' }).getAttribute('aria-current')).toBe('page');
  expect(screen.queryByRole('navigation', { name: '设置分类' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '团队记忆' })).toBeNull();
});

it('searching settings preserves the open form until an explicit destination is chosen', async () => {
  setup('/settings');
  fireEvent.change(screen.getByRole('textbox', { name: '设置草稿' }), {
    target: { value: '保留输入' }
  });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索设置' }), {
    target: { value: '我的设备' }
  });
  const nav = screen.getByRole('navigation', { name: '设置分类' });
  expect(within(nav).getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('textbox', { name: '设置草稿' })).toHaveProperty('value', '保留输入');
  fireEvent.click(within(nav).getByRole('link', { name: '我的设备' }));
  expect(await screen.findByLabelText('当前分类地址')).toHaveProperty(
    'textContent',
    '/profile/devices'
  );
});

it('keeps every existing management destination inside the same settings navigation', async () => {
  state.mode = 'cloud';
  setup('/settings');
  const nav = screen.getByRole('navigation', { name: '设置分类' });
  expect(within(nav).queryByRole('link', { name: 'GenUI' })).toBeNull();
  for (const name of ['连接的服务', '授权', '下载应用', '管理后台']) {
    expect(within(nav).queryByRole('link', { name })).toBeNull();
  }
  for (const group of settingsGroups) {
    for (const item of group.items) {
      const link = within(nav).getByRole('link', { name: item.label });
      expect(link.getAttribute('href')).toBe(item.href);
    }
  }
  await act(async () => fireEvent.click(within(nav).getByRole('link', { name: '我的设备' })));
  expect(screen.getByLabelText('当前分类地址').textContent).toBe('/profile/devices');
  expect(screen.getByRole('heading', { name: '我的设备', level: 1 })).toBeTruthy();
});

it('keeps preferences first and exposes account resources directly', () => {
  setup('/settings');
  const nav = screen.getByRole('navigation', { name: '设置分类' });
  const card = within(nav).getByRole('link', { name: '账号' });
  expect(within(nav).getAllByRole('link')[0].getAttribute('href')).toBe('/settings');
  fireEvent.click(card);
  expect(screen.getByLabelText('当前分类地址').textContent).toBe('/profile');
});

it('uses the same settings groups on mobile and enters device connections directly', async () => {
  state.compact = true;
  setup('/settings');
  expect(screen.queryByRole('link', { name: '记忆' })).toBeNull();
  // Capability management lives in the capability market, not the settings list.
  expect(screen.queryByRole('link', { name: '插件' })).toBeNull();
  expect(screen.queryByRole('link', { name: '技能' })).toBeNull();
  for (const group of settingsGroups)
    expect(screen.getByRole('region', { name: group.label })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: '我的设备' }));
  expect(await screen.findByLabelText('当前分类地址')).toHaveProperty(
    'textContent',
    '/profile/devices'
  );
});

it.each([false, true])(
  'local settings use the owner contract without requesting connection state (compact=%s)',
  (compact) => {
    state.mode = 'local';
    state.compact = compact;
    setup('/settings');
    expect(state.connection).not.toHaveBeenCalled();
    expect(screen.queryByText('我的账号')).toBeNull();
    expect(screen.queryByRole('link', { name: '个人中心' })).toBeNull();
    expect(screen.getByRole('link', { name: '我的设备' }).getAttribute('href')).toBe(
      '/profile/devices'
    );
    for (const name of ['账号', 'API Keys', 'Token 用量', '费用账单'])
      expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.queryByRole('link', { name: '服务连接' })).toBeNull();
  }
);

it.each(['loading', 'unauthenticated', 'authenticated'])(
  'native settings do not invent an account during %s',
  (status) => {
    state.native = true;
    state.compact = true;
    state.mode = 'local';
    state.status = status;
    setup('/settings');
    expect(screen.queryByText('我的账号')).toBeNull();
    expect(screen.queryByRole('button', { name: '登录 KeeCo' })).toBeNull();
    expect(screen.queryByRole('link', { name: '账号' })).toBeNull();
    expect(screen.queryByRole('region', { name: '设备' })).toBeNull();
  }
);

it('shows the native default and keeps home filters across a device switch', async () => {
  state.native = state.compact = true;
  state.mode = 'local';
  setup('/settings', '/?homeTab=todos');
  expect(screen.getByRole('link', { name: '常规' }).getAttribute('href')).toBe(
    '/settings?section=general'
  );
  const model = screen.getByRole('link', { name: '模型' });
  expect(model.getAttribute('href')).toBe('/settings/models');
  expect(within(model).getByText('本机测试模型')).toBeTruthy();
  // Capability management retired to the capability market: the settings list
  // no longer repeats the market's own entries.
  expect(screen.queryByRole('link', { name: '插件' })).toBeNull();
  expect(screen.queryByRole('link', { name: '智能体' })).toBeNull();
  expect(screen.queryByRole('link', { name: '技能' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /KeeCo.*本机空间/ }));
  const sheet = await screen.findByRole('dialog', { name: '切换设备' });
  fireEvent.click(within(sheet).getByRole('button', { name: /办公电脑/ }));
  expect((await screen.findByLabelText('当前分类地址')).textContent).toBe(
    '/?homeTab=todos&homeDevice=' + state.deviceId
  );
});

it('retains the source device of a remote session without copying its query to local home', async () => {
  state.native = state.compact = true;
  state.mode = 'local';
  setup(
    '/settings',
    '/session/0194b125-d88f-7cf5-a8b1-0ece3c811846?device=' + state.deviceId + '#draft'
  );
  fireEvent.click(screen.getByRole('button', { name: /KeeCo.*办公电脑/ }));
  const sheet = await screen.findByRole('dialog', { name: '切换设备' });
  expect(
    within(sheet)
      .getByRole('button', { name: /办公电脑/ })
      .getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(within(sheet).getByRole('button', { name: /我的手机/ }));
  expect((await screen.findByLabelText('当前分类地址')).textContent).toBe('/');
});

it.each([
  '/profile',
  '/profile/card',
  '/profile/token',
  '/profile/billing',
  '/profile/insights',
  '/profile/api-keys'
])(
  'redirects local account bookmark %s before mounting account content and retains return state',
  (path) => {
    state.mode = 'local';
    const accountContent = vi.fn(() => <p>账号内容</p>);
    function Destination() {
      const location = useLocation();
      return (
        <output aria-label="返回上下文">
          {location.pathname}:{location.state?.returnTo}
        </output>
      );
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: path, state: { returnTo: '/session/original' } }]}>
        <Routes>
          <Route element={<SettingsProfileLayout />}>
            <Route path={path} Component={accountContent} />
            <Route path="/profile/devices" element={<Destination />} />
            <Route path="/profile/connections" element={<Destination />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    const destination = 'devices';
    expect(screen.getByLabelText('返回上下文').textContent).toBe(
      `/profile/${destination}:/session/original`
    );
    expect(accountContent).not.toHaveBeenCalled();
  }
);

it('keeps permission management in each capability without a separate overview entry', () => {
  setup('/settings/capabilities/plugins');
  const nav = screen.getByRole('navigation', { name: '设置分类' });
  expect(within(nav).queryByRole('link', { name: '授权管理' })).toBeNull();
  // Capability management retired to the capability market; the settings
  // navigation no longer repeats the market's own entries.
  expect(within(nav).queryByRole('link', { name: '插件' })).toBeNull();
  expect(within(nav).queryByRole('link', { name: '智能体' })).toBeNull();
  expect(screen.getByLabelText('当前分类地址').textContent).toBe('/settings/capabilities/plugins');
});

it('switches the settings search label and placeholder with the interface language', async () => {
  try {
    setup('/settings');
    await act(() => i18n.changeLanguage('en-US'));
    expect(
      screen.getByRole('searchbox', { name: 'Search settings' }).getAttribute('placeholder')
    ).toBe('Search settings');
    expect(screen.queryByPlaceholderText('搜索设置')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Basic settings' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'My devices' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Version and help' })).toBeTruthy();
    await act(() => i18n.changeLanguage('zh-CN'));
    expect(screen.getByRole('searchbox', { name: '搜索设置' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});
