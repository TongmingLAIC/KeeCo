import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { feishuWorkSources, type FeishuWorkView } from '@keeco/contracts';
import { useFeishuWork } from './FeishuWork';
import type { KeeBinding } from './workspace';

const api = vi.hoisted(() => ({ command: vi.fn(), get: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: api.command, apiGet: api.get }));
vi.mock('@keeco/shared/hooks', () => ({
  useSelfExecutionModels: () => ({
    isSuccess: true,
    data: [
      {
        modelCatalogId: 'catalog',
        modelId: 'model',
        displayName: '测试模型',
        providerName: '测试服务'
      }
    ]
  })
}));
afterEach(() => {
  cleanup();
  api.command.mockReset();
  api.get.mockReset();
});

const endpoint = '/api/v1/feishu/work';
const installationId = '0193f649-1409-7450-95cd-637f96079c11';
const connectionId = '0193f649-1409-7450-95cd-637f96079c12';
const resident: KeeBinding = {
  homeSessionId: 'home',
  greeting: '',
  installationId: 'installation',
  status: 'active',
  version: '2.1.0',
  quietHours: null,
  attention: [],
  instructions: '',
  skills: []
};
const view: FeishuWorkView = {
  enabled: false,
  revision: 7,
  coverage: [],
  findings: [],
  running: false
};
function show(page: 'settings' | 'follow-up', query = '') {
  const url =
    page === 'settings'
      ? '/kee?view=settings&pane=feishu' + query
      : '/kee?view=follow-up&finding=card';
  function Surface() {
    return useFeishuWork({ scope: ['owner'], resident, view: page, defaultModel: 'catalog' }).panel;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <Surface />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const installs = '/api/v1/standard-plugins/installations';
const secondId = '0193f649-1409-7450-95cd-637f96079c13';
const appId = '0193f649-1409-7450-95cd-637f96079c14';
const route = '&installationId=' + installationId + '&connectionId=' + connectionId + '&sources=';
const person = {
  kind: 'user',
  id: connectionId,
  label: '本人',
  tenantKey: 'org',
  clientId: 'cli_one',
  status: 'active'
};
const access = {
  selectedId: connectionId,
  identities: [person],
  userBinding: { connectionId, appId: 'test', authMethod: 'device-code' },
  account: {
    status: 'active',
    scopes: Object.values(feishuWorkSources).flatMap((s) => s.scopes),
    disabledModules: []
  },
  mcpCatalog: ['approval.tasks.query', 'approval.instances.get'].map((name, index) => ({
    name,
    id: 'mcp-catalog-' + name,
    risk: 'read',
    scopes: [[feishuWorkSources.approval.scopes[index]]]
  }))
};
function setup({
  saved = view,
  users = access,
  identity = access,
  application = access
}: { saved?: FeishuWorkView; users?: unknown; identity?: unknown; application?: unknown } = {}) {
  api.get.mockImplementation(
    async (path: string, options?: { query?: { view?: string; identity?: string } }) => {
      if (path === endpoint) return saved;
      if (path === installs)
        return [
          {
            revision: { packageKey: '@keeco/plugins/feishu' },
            installation: { id: installationId, observedState: 'active' }
          }
        ];
      if (path === installs + '/' + installationId + '/feishu-permissions') {
        if (!options?.query?.view) return application;
        return options.query.identity ? identity : users;
      }
      throw Error(path);
    }
  );
}

it('binds consent to a preview of the selected Feishu connection, sources and model', async () => {
  setup();
  api.command
    .mockResolvedValueOnce({ chats: [{ id: 'oc_team', name: '项目讨论组' }] })
    .mockResolvedValueOnce({ previewId: 'first', coverage: [], findings: [] })
    .mockResolvedValueOnce({ previewId: '', coverage: [], findings: [] })
    .mockResolvedValueOnce({ previewId: 'latest', coverage: [], findings: [] })
    .mockResolvedValueOnce(view);
  show('settings');
  await screen.findByText(/请选择要预读的资料/);
  fireEvent.click(screen.getByRole('checkbox', { name: '群消息' }));
  fireEvent.change(await screen.findByLabelText('指定群聊'), { target: { value: '项目' } });
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  fireEvent.click(await screen.findByText(/项目讨论组/));
  fireEvent.click(screen.getByRole('button', { name: '只读预览' }));
  await screen.findByRole('button', { name: '确认启用' });
  expect(api.command).toHaveBeenNthCalledWith(
    1,
    endpoint + '/chats',
    { installationId, connectionId, query: '项目' },
    { inheritTenantScope: false }
  );
  expect(api.command).toHaveBeenNthCalledWith(
    2,
    endpoint + '/preview',
    expect.objectContaining({
      installationId,
      connectionId,
      chatIds: ['oc_team'],
      approvals: false,
      mail: 'off',
      modelId: 'catalog'
    }),
    { inheritTenantScope: false }
  );
  fireEvent.click(screen.getByText('检查轮到我处理的审批'));
  expect(screen.queryByRole('button', { name: '确认启用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '只读预览' }));
  await screen.findByText(/尚未核实读取权限/);
  expect(screen.queryByRole('button', { name: '确认启用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新预览' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认启用' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenLastCalledWith(
      endpoint,
      { action: 'enable', previewId: 'latest', revision: 7 },
      { inheritTenantScope: false }
    )
  );
});

const checkedAt = '2026-11-01T00:00:00Z';
const data: FeishuWorkView = {
  ...view,
  enabled: true,
  checkedAt,
  settings: {
    installationId,
    connectionId,
    modelId: 'catalog',
    chatIds: [],
    mail: 'off',
    approvals: true,
    timezone: 'Asia/Shanghai',
    briefTime: '09:00',
    leadMinutes: 120,
    notify: false
  },
  coverage: [{ source: 'approvals', checkedAt, read: 1, complete: false, gaps: ['附件不可读'] }],
  findings: [
    {
      id: 'card',
      key: 'order:PO-100',
      revision: 2,
      updatedAt: checkedAt,
      state: 'candidate',
      title: '核对采购',
      level: 'urgent',
      reason: '超出预算',
      summary: '差额 350 元',
      action: '询问采购人',
      refs: [{ source: 'approval', id: 'task', scope: 'order', label: '采购申请' }],
      gaps: []
    }
  ]
};
it('uses the finding revision and hides evidence on a failed authorization check', async () => {
  api.get
    .mockResolvedValueOnce(data)
    .mockResolvedValue({ ...data, error: '授权已失效', coverage: [] });
  api.command.mockResolvedValue(data);
  show('follow-up');
  await screen.findByText('差额 350 元');
  expect(screen.getByText('附件不可读')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '跟进' }));
  await screen.findByText('授权已失效');
  expect(api.command).toHaveBeenCalledWith(
    endpoint + '/respond',
    { id: 'card', revision: 2, action: 'track' },
    { inheritTenantScope: false }
  );
  expect(screen.queryByText('差额 350 元')).toBeNull();
  expect(screen.queryByText(/采购申请/)).toBeNull();
});

it.each(['open', 'waiting'] as const)(
  'ignores a single %s reminder without dismissing the item',
  async (state) => {
    const current = { ...data, findings: [{ ...data.findings[0]!, state, itemId: 'item' }] };
    api.get.mockResolvedValue(current);
    api.command.mockResolvedValue(current);
    show('follow-up');
    fireEvent.click(await screen.findByRole('button', { name: '忽略本次' }));
    await screen.findByText('已忽略本次提醒。');
    expect(api.command).toHaveBeenCalledWith(
      endpoint + '/respond',
      { id: 'card', revision: 2, action: 'ignore' },
      { inheritTenantScope: false }
    );
  }
);

it('separates only the reviewed non-approval reference at its original index', async () => {
  const initial = data.findings[0]!;
  const refs = [
    ...initial.refs,
    { source: 'mail', scope: 'INBOX', id: 'mail', label: '收件箱' },
    { source: 'chat', scope: 'oc_team', id: '', label: '材料不可用' }
  ];
  api.get.mockResolvedValue({ ...data, findings: [{ ...initial, refs }] });
  api.command.mockResolvedValue(data);
  show('follow-up');
  fireEvent.click(await screen.findByText(/查看来源/));
  expect(screen.queryByRole('button', { name: '忽略本次' })).toBeNull();
  const unlink = screen.getAllByRole('button', { name: '解除关联' });
  expect(unlink).toHaveLength(2);
  expect(unlink[1]!.hasAttribute('disabled')).toBe(true);
  fireEvent.click(unlink[0]!);
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认解除' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith(
      endpoint + '/respond',
      { id: 'card', revision: 2, action: 'separate', refIndex: 1 },
      { inheritTenantScope: false }
    )
  );
});

it('carries the exact account and sources into a draft and defaults to unread without previewing', async () => {
  setup({
    users: {
      ...access,
      identities: [{ ...person, id: secondId, label: '其他账号' }, person],
      selectedId: secondId,
      mcpCatalog: undefined
    }
  });
  api.command.mockResolvedValue({ previewId: 'sample', coverage: [], findings: [] });
  show('settings', route + 'chat,mail');
  await screen.findByLabelText('指定群聊');
  expect(api.get).toHaveBeenCalledWith(
    installs + '/' + installationId + '/feishu-permissions',
    expect.objectContaining({ query: { view: 'account', identity: connectionId } })
  );
  expect(screen.getByText('仅预读未读邮件')).toBeTruthy();
  expect(screen.getByRole('button', { name: '只读预览' }).hasAttribute('disabled')).toBe(true);
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', { name: '群消息' }));
  fireEvent.click(screen.getByRole('button', { name: '只读预览' }));
  await screen.findByRole('button', { name: '确认启用' });
  expect(api.command).toHaveBeenCalledWith(
    endpoint + '/preview',
    expect.objectContaining({
      installationId,
      connectionId,
      mail: 'unread',
      chatIds: [],
      approvals: false
    }),
    { inheritTenantScope: false }
  );
});

it.each(['installation', 'connection'])(
  'never replaces an unavailable %s from the link with a different account',
  async (field) => {
    setup();
    show(
      'settings',
      route.replace(field === 'installation' ? installationId : connectionId, secondId) + 'mail'
    );
    await screen.findByText(field === 'installation' ? /原飞书安装不可用/ : /原飞书账号已不可用/);
    expect(screen.queryByLabelText('飞书邮箱')).toBeNull();
    expect(screen.getByRole('button', { name: '只读预览' }).hasAttribute('disabled')).toBe(true);
    expect(api.command).not.toHaveBeenCalled();
  }
);

it('preserves the existing subscription until choosing to adopt the new selection', async () => {
  setup({ saved: data });
  show('settings', route + 'mail');
  await screen.findByRole('checkbox', { name: '检查轮到我处理的审批', checked: true });
  expect(screen.queryByLabelText('飞书邮箱')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '采用本次选择' }));
  await screen.findByText('仅预读未读邮件');
  expect(
    screen.getByRole('checkbox', { name: '检查轮到我处理的审批', checked: false })
  ).toBeTruthy();
  expect(api.command).not.toHaveBeenCalled();
});

it('directs missing personal permissions back to the selected sources without enabling them', async () => {
  setup({ users: { ...access, account: { ...access.account, disabledModules: ['mcp-mail'] } } });
  show('settings', route + 'mail,approval&purchase=1');
  const link = await screen.findByRole('link', { name: '去飞书补充只读授权' });
  const params = new URL((link as HTMLAnchorElement).href).searchParams;
  expect(Object.fromEntries(params)).toEqual({
    plugin: '@keeco/plugins/feishu',
    setup: 'work',
    connectionId,
    sources: 'mail,approval',
    purchase: '1'
  });
  expect(screen.queryByLabelText('预算表范围')).toBeNull();
  expect(screen.getByRole('button', { name: '只读预览' }).hasAttribute('disabled')).toBe(true);
  expect(api.command).not.toHaveBeenCalled();
});

it('shows budget details only when the matching app and organization have the required grants', async () => {
  const app = { ...person, kind: 'app', id: appId, label: '采购应用' };
  const application = {
    ...access,
    identities: [person, app],
    appBinding: {
      appId: 'test',
      authMethod: 'client-credentials',
      connectionId: appId,
      grantedScopes: [
        'tenant:tenant:readonly',
        'approval:approval:readonly',
        'sheets:spreadsheet:readonly'
      ]
    }
  };
  setup({
    application: { ...application, identities: [person, { ...app, tenantKey: 'unrelated' }] }
  });
  show('settings', route + 'approval&purchase=1');
  const grant = await screen.findByRole('link', { name: '去飞书授权采购预审' });
  expect(grant.getAttribute('href')).toContain('&grant=app');
  expect(screen.queryByLabelText('预算表范围')).toBeNull();
  expect(screen.getByRole('checkbox', { name: '核对采购预算', checked: true })).toBeTruthy();
  cleanup();
  setup({ application });
  show('settings', route + 'approval&purchase=1');
  await screen.findByLabelText('预算表范围');
  expect(screen.getByText(/采购预算使用 采购应用/)).toBeTruthy();
  expect(api.command).not.toHaveBeenCalled();
});
