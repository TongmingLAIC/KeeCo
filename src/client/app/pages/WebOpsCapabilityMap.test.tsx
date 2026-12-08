import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebOpsCapabilityMap } from './WebOpsCapabilityMap';
import { i18n } from '../../shared/i18n';

const apiGet = vi.hoisted(() => vi.fn());
const owner = {
  kind: 'local-owner' as const,
  ownerId: 'owner',
  id: 'local-user',
  name: '',
  email: '',
  roles: []
};
vi.mock('../../shared/api/client', async (original) => ({
  ...(await original<object>()),
  apiGet
}));
vi.mock('../../shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: owner })
}));

beforeEach(() => {
  apiGet
    .mockReset()
    .mockImplementation(async (path: string) =>
      path === '/api/v1/session-plugins' ? { items: [] } : { enabled: false }
    );
});
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('zh-CN');
  vi.restoreAllMocks();
});

const browserPkg = {
  packageId: 'pkg-browser',
  packageKey: 'keeco-builtin-browser',
  builtin: 'browser',
  digest: 'sha256:browser',
  originalVersion: null,
  name: '浏览器',
  summary: '浏览器工具。',
  components: [],
  platformState: 'active'
};

const appweavePkg = {
  packageId: 'pkg-appweave',
  packageKey: '@keeco/plugins/appweave',
  builtin: 'appweave',
  digest: 'sha256:appweave',
  originalVersion: '1.0.0',
  name: '灵玑织语',
  summary: '织语从授权的网站或数据库提炼业务模型。',
  components: [],
  publicActions: [
    {
      id: 'appweave.capture',
      title: '录制网站证据',
      description: '在已授权的网站标签页里录制操作和网络请求。',
      translations: {
        'zh-CN': {
          title: '录制网站证据',
          description: '在已授权的网站标签页里录制操作和网络请求。'
        }
      }
    },
    {
      id: 'appweave.context.prepare',
      title: '准备概念抽取',
      description: '从录制证据准备逐页的业务概念抽取任务。'
    },
    {
      id: 'appweave.semantic.prepare',
      title: '准备语义映射',
      description: '准备实体到表、表到实体的分析任务。'
    },
    { id: 'appweave.task.collect', title: '校验并收卷', description: '运行织语的校验和收卷流程。' },
    {
      id: 'appweave.skills.export',
      title: '导出技能',
      description: '把收卷完成的技能转换成经过校验的 KeeCo 插件包。'
    }
  ],
  capabilityGroups: [
    {
      id: 'evidence',
      title: '证据采集',
      summary: '录制与探查授权范围内的材料。',
      capabilities: ['appweave.capture']
    }
  ]
};

const kleinPkg = {
  packageId: 'pkg-klein',
  packageKey: '@keeco/plugins/klein',
  builtin: 'klein',
  digest: 'sha256:klein',
  originalVersion: '2.0.0',
  name: '灵玑拓镜',
  summary: '拓镜把重复的网页操作整理成可执行的任务图。',
  components: [],
  publicActions: [
    {
      id: 'klein.observe',
      title: '采集页面证据',
      description: '从当前会话选中的网站标签页采集页面结构证据。'
    },
    { id: 'klein.inspect', title: '查看项目', description: '检查已授权的网站项目。' },
    { id: 'klein.draft', title: '起草任务图', description: '从业务步骤开始一份新的工作流草稿。' },
    {
      id: 'klein.compile',
      title: '编译插件',
      description: '核对工作流步骤后，生成可安装的 KeeCo 插件。'
    },
    {
      id: 'klein.install',
      title: '安装插件',
      description: '安装编译好的插件；需要时绑定选定的网站。'
    }
  ]
};

function sessionItem(packageKey: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-' + packageKey,
    packageKey,
    selectable: true,
    availability: 'ready',
    configurationRequired: false,
    configurationStatus: 'not_required',
    selection: {
      installationId: 'i-' + packageKey,
      controlVersion: 3,
      operations: [packageKey === '@keeco/plugins/appweave' ? 'appweave.capture' : 'klein.draft']
    },
    operations: [],
    abilities: [],
    surfaces: [],
    ...overrides
  };
}

function communityStatus() {
  return {
    enabled: true,
    settingsUrl: 'https://community.example/settings',
    submissionsUrl: 'https://community.example/submissions',
    authorizationRequest: null,
    authorizationNotice: null,
    reconnectRequired: false,
    account: { id: 'account-1', username: 'weaver' },
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    credentialStorage: false,
    attribution: 'weaver',
    authorization: { state: 'verified', canPublish: true, scopes: ['capabilities:submit'] }
  };
}

type RenderOptions = {
  catalog?: unknown[];
  statusOf?: (pkg: { packageKey: string }) => string;
  items?: unknown[];
  community?: unknown;
};

function renderMap({ catalog = [], statusOf, items = [], community }: RenderOptions = {}) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === '/api/v1/session-plugins') return { items };
    if (path === '/api/v1/linkee-community') return community ?? { enabled: false };
    throw new Error('unexpected api path: ' + path);
  });
  const go = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WebOpsCapabilityMap
        catalog={catalog as never[]}
        language="zh-CN"
        statusOf={statusOf ?? (() => 'not-installed')}
        href={(plugin) => '/market/plugins?plugin=' + encodeURIComponent(plugin ?? '')}
        go={go}
        contextOf={(key) => ({ pluginFocus: key })}
      />
    </QueryClientProvider>
  );
  return { go };
}

it('renders the three layers with tool nodes and declared action nodes', async () => {
  const { go } = renderMap({
    catalog: [browserPkg, appweavePkg, kleinPkg],
    statusOf: (pkg) => (pkg.packageKey === browserPkg.packageKey ? 'active' : 'not-installed'),
    items: [sessionItem('@keeco/plugins/appweave')]
  });
  expect(await screen.findByRole('region', { name: 'Web 操作能力路径' })).toBeTruthy();
  expect(screen.getByText('观察')).toBeTruthy();
  expect(screen.getByText('理解')).toBeTruthy();
  expect(screen.getByText('执行')).toBeTruthy();
  expect(screen.getAllByText('桌面观察与操作').length).toBe(2);
  expect(screen.getAllByText('网页观察与操作').length).toBe(2);
  expect(screen.getByText('录制网站证据')).toBeTruthy();
  // Ready platform tools read as installed; the directory entry is a look-up.
  expect(screen.getAllByText('已装').length).toBeGreaterThan(0);
  expect(go).not.toHaveBeenCalled();
});

it('sends an installed, authorized action node straight to a prefilled session', async () => {
  const { go } = renderMap({
    catalog: [appweavePkg],
    statusOf: () => 'active',
    items: [sessionItem('@keeco/plugins/appweave')]
  });
  const direct = await screen.findAllByRole('button', { name: '直达' });
  fireEvent.click(direct[0]!);
  // The launch carries the plugin selection through the existing
  // location.state.sessionPlugins channel, so the instruction reaches the
  // plugin's real session operation instead of dying as prose.
  await waitFor(() =>
    expect(go).toHaveBeenCalledWith('/session', {
      state: {
        launchPrompt:
          '/appweave.capture 请用织语在当前网站标签页录制我要执行的操作，并采集页面与接口证据。',
        sessionPlugins: [sessionItem('@keeco/plugins/appweave').selection]
      }
    })
  );
});

it('routes an unauthorized product to its detail page for activation', async () => {
  const { go } = renderMap({
    catalog: [kleinPkg],
    statusOf: () => 'active',
    items: [
      sessionItem('@keeco/plugins/klein', {
        configurationRequired: true,
        configurationStatus: 'unconfigured'
      })
    ]
  });
  const authorize = await screen.findAllByRole('button', { name: '去授权' });
  fireEvent.click(authorize[0]!);
  await waitFor(() =>
    expect(go).toHaveBeenCalledWith(
      '/market/plugins?plugin=' + encodeURIComponent('@keeco/plugins/klein'),
      { state: { pluginFocus: '@keeco/plugins/klein' } }
    )
  );
});

it('routes an uninstalled product to its detail page for installation', async () => {
  const { go } = renderMap({ catalog: [kleinPkg], statusOf: () => 'not-installed' });
  const install = await screen.findAllByRole('button', { name: '安装' });
  fireEvent.click(install[0]!);
  await waitFor(() =>
    expect(go).toHaveBeenCalledWith(
      '/market/plugins?plugin=' + encodeURIComponent('@keeco/plugins/klein'),
      { state: { pluginFocus: '@keeco/plugins/klein' } }
    )
  );
});

it('offers the community contribution entry only for a ready, connected product', async () => {
  renderMap({
    catalog: [appweavePkg, kleinPkg],
    statusOf: () => 'active',
    items: [sessionItem('@keeco/plugins/appweave')],
    community: communityStatus()
  });
  const entries = await screen.findAllByRole('button', { name: /投稿到社区/ });
  expect(entries.length).toBe(1);
  fireEvent.click(entries[0]!);
  // The drawer prefills the product identity; protocol stays the native default.
  const drawer = await screen.findByText('向社区投稿');
  expect(drawer).toBeTruthy();
  const nameInput = screen.getByLabelText('名称') as HTMLInputElement;
  expect(nameInput.value).toBe('灵玑织语');
  // AntD renders the Select value as text, not a native select value.
  expect(screen.getByText('native')).toBeTruthy();
  const receipt = screen.getByRole('note');
  expect(receipt.textContent).toContain('安装回执');
  expect(receipt.textContent).toContain('sha256:appweave'.slice(0, 12));
});

it('hides the contribution entry without a connected community account', async () => {
  renderMap({
    catalog: [appweavePkg],
    statusOf: () => 'active',
    items: [sessionItem('@keeco/plugins/appweave')],
    community: { enabled: false }
  });
  await screen.findAllByRole('button', { name: '直达' });
  expect(screen.queryAllByRole('button', { name: /投稿到社区/ })).toEqual([]);
});

it('keeps the static receipt honest about its ledger scope', async () => {
  renderMap({
    catalog: [appweavePkg],
    statusOf: () => 'active',
    items: [sessionItem('@keeco/plugins/appweave')],
    community: communityStatus()
  });
  const entries = await screen.findAllByRole('button', { name: /投稿到社区/ });
  expect(entries.length).toBe(1);
  // The receipt note exists only once the drawer opens; nothing is fabricated before.
  expect(screen.queryByRole('note')).toBeNull();
  fireEvent.click(entries[0]!);
  const receipt = await screen.findByRole('note');
  expect(within(receipt).getByText(/静态展示，本期不随投稿披露/)).toBeTruthy();
  expect(receipt.textContent).toContain('1.0.0');
});
