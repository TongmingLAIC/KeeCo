import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { apiRequest } from '@keeco/shared/api/client';
import type { StarmapAgentGroup } from '@keeco/contracts';
import ConnectionTopologyPage from './ConnectionTopologyPage';

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiRequest: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'test-owner', tenantId: 'test-tenant' } })
}));
vi.mock('@keeco/shared/api/protocolAgents', () => ({
  useProtocolAgents: () => ({ supported: false, query: {} })
}));
vi.mock('./StarmapConnectionActions', () => ({ StarmapConnectionActions: () => null }));

function show(local = true, devices = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <ConnectionTopologyPage local={local} {...(!devices && { workspace: 'page' as const })} />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

const status = {
  available: true,
  device: { deviceId: 'here', label: '本机' },
  pairs: [
    {
      id: 'pair',
      peerDeviceId: 'peer',
      label: '笔记本',
      state: 'paired',
      acknowledged: true,
      revocationPending: false,
      grants: []
    }
  ]
};
const path = '/api/v1/starmap/agent-groups';
const member = { id: 'agent:research', name: '资料助手' };

function expectNoDetails() {
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
}

it('keeps the last measured device visible while refreshing the compact topology', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url.endsWith('/lan/status'))
      return new Promise((done) => {
        resolve = done;
      });
    if (url === path) return { groups: [], candidates: [] };
    throw new Error(url);
  });
  show(true, true);
  expect(await screen.findByText('正在读取连接…')).toBeTruthy();
  const measured = {
    ...status,
    pairs: [{ ...status.pairs[0], connection: { state: 'connected', path: 'lan' } }]
  };
  resolve(measured);
  const graph = within(await screen.findByRole('group', { name: '拓扑图' }));
  const device = graph.getByRole('button', { name: /笔记本.*最近可达/ });
  fireEvent.click(screen.getByRole('button', { name: '刷新连接状态' }));
  await screen.findByRole('button', { name: '正在刷新连接状态' });
  expect(graph.getByRole('button', { name: /笔记本.*最近可达/ })).toBe(device);
  resolve(status);
  expect(await graph.findByRole('button', { name: /笔记本.*未探测/ })).toBe(device);
});

it('checks one pairing, shows the failed observation and lets the user retry from its details', async () => {
  const user = userEvent.setup();
  let observation: 'unavailable' | 'connected' | undefined;
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(apiRequest).mockImplementation(async (url, options) => {
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url.endsWith('/lan/status'))
      return {
        ...status,
        pairs: [
          {
            ...status.pairs[0],
            connection: observation && {
              state: observation,
              path: observation === 'connected' ? 'wss-relay' : null,
              observedAt: '2026-12-04T00:00:00Z'
            }
          }
        ]
      };
    if (url.endsWith('/lan/resource-grants')) return { grants: [] };
    if (url.endsWith('/lan/check-connection')) {
      expect(options?.body).toEqual({ pairingId: 'pair' });
      if (!observation) {
        observation = 'unavailable';
        throw new Error('offline');
      }
      await wait;
      observation = 'connected';
      return { label: '笔记本' };
    }
    if (url === path) return { groups: [], candidates: [] };
    throw new Error(url);
  });
  show();
  await user.click(screen.getByRole('tab', { name: '列表' }));
  await user.click(await screen.findByRole('button', { name: /路径待探测.*未探测/ }));
  const details = within(await screen.findByRole('complementary', { name: '关系详情' }));
  expect(details.getByText('设备已配对')).toBeTruthy();
  await user.click(details.getByRole('button', { name: '检查连接' }));
  await user.click(await details.findByRole('button', { name: '重试连接' }));
  expect(await details.findByText('正在重连')).toBeTruthy();
  finish();
  expect(await details.findByText('最近可达')).toBeTruthy();
  expect(details.getByText('云中继')).toBeTruthy();
  expect(details.queryByRole('alert')).toBeNull();
});

it('keeps edge metadata and directory messages with each local neighbor and reveals search results in their own subtree', async () => {
  const user = userEvent.setup();
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/lan/status'))
      return {
        ...status,
        pairs: [
          { ...status.pairs[0], connection: { state: 'connected', path: 'webrtc-direct' } },
          { ...status.pairs[0], id: 'previous-pair', revocationPending: true }
        ]
      };
    if (url.endsWith('/account/connection'))
      return {
        mode: 'local',
        connections: [
          {
            id: 'endpoint',
            instanceId: 'studio-service',
            accountId: 'account',
            deviceId: 'here',
            baseUrl: 'https://studio.example',
            enterprises: [{ id: 'studio', name: '联合研究院' }],
            state: 'connected',
            availability: 'available'
          }
        ]
      };
    if (url.endsWith('/resources/catalog')) return { agents: [], models: [], agentGroups: [] };
    if (url.endsWith('/lan/agent-groups')) return { state: 'not-shared', groups: [] };
    if (url === path)
      return {
        canManage: true,
        candidates: [member],
        groups: [{ id: 'research', name: '检索协作组', version: 1, members: [member] }]
      };
    throw new Error(url);
  });
  show();
  await user.click(await screen.findByRole('tab', { name: '列表' }));
  const list = within(await screen.findByRole('list', { name: '节点列表' }));
  const host = await list.findByRole('button', { name: /^本机/ });
  expect(list.getAllByRole('listitem')[0]).toBe(host.closest('li'));
  const index = within(list.getByRole('navigation', { name: '连接关系' }));
  index.getByRole('button', { name: /^上游服务/ }).focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(list.getByRole('heading', { name: /^上游服务/ }));
  const upstream = within(list.getByRole('list', { name: '上游服务' }));
  const service = upstream.getByRole('button', { name: /^联合研究院/ });
  const serviceRow = service.closest('li')!;
  expect(within(serviceRow).getByRole('button', { name: /HTTPS · JSON.*已连接/ })).toBeTruthy();
  const peers = within(list.getByRole('list', { name: '对等设备' }));
  const peer = peers.getByRole('button', { name: /^笔记本/ });
  const peerRow = peer.closest('li')!;
  expect(
    within(peerRow).getByRole('button', { name: /WebRTC DataChannel · mTLS 1\.3 · JSON.*最近可达/ })
  ).toBeTruthy();
  expect(
    within(peerRow).getByRole('button', { name: /路径待探测.*mTLS 1\.3 · JSON.*撤销待确认/ })
  ).toBeTruthy();
  expect(list.queryByRole('list', { name: '下游设备' })).toBeNull();
  expect(list.queryByText('暂无可见的智能体群。')).toBeNull();
  await user.click(service);
  expect(await within(serviceRow).findByText('暂无可见的智能体群。')).toBeTruthy();
  await user.click(peer);
  expect(await within(peerRow).findByText('此实体尚未共享群目录。')).toBeTruthy();
  expect(within(peerRow).queryByText('暂无可见的智能体群。')).toBeNull();
  expect(within(serviceRow).queryByText('此实体尚未共享群目录。')).toBeNull();
  expect(host.getAttribute('aria-expanded')).toBe('false');

  await user.click(screen.getByRole('button', { name: '查找节点' }));
  const search = within(screen.getByRole('dialog', { name: '查找节点' }));
  await user.type(search.getByPlaceholderText('搜索实体、群或成员'), '资料助手');
  expect(await search.findByRole('button', { name: /资料助手.*检索协作组/ })).toBeTruthy();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '查找节点' }))
  );
  expect(screen.getByRole('tab', { name: '列表' }).getAttribute('aria-selected')).toBe('true');
  expect(host.getAttribute('aria-expanded')).toBe('true');
  const hostRow = within(host.closest('li')!);
  const group = hostRow.getByRole('button', { name: /^检索协作组/ });
  expect(group.getAttribute('aria-expanded')).toBe('true');
  const groupRow = within(group.closest('li')!);
  expect(groupRow.getByRole('button', { name: /^资料助手/ }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(peers.queryByRole('button', { name: /^资料助手/ })).toBeNull();
  group.focus();
  await user.keyboard(' ');
  expect(group.getAttribute('aria-expanded')).toBe('false');
  expect(groupRow.queryByRole('button', { name: /^资料助手/ })).toBeNull();
  expect(host.getAttribute('aria-expanded')).toBe('true');
  expectNoDetails();
});

it('starts the service directory at the current service and shows its authorized downstream device', async () => {
  const user = userEvent.setup();
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/account/connection'))
      return {
        mode: 'cloud',
        instanceId: 'studio-service',
        connections: [
          {
            id: 'endpoint',
            accountId: 'account',
            deviceId: 'desk',
            name: '工作站',
            baseUrl: 'https://studio.example',
            state: 'connected',
            availability: 'available'
          }
        ]
      };
    throw new Error(url);
  });
  show(false);
  await user.click(await screen.findByRole('tab', { name: '列表' }));
  const list = within(await screen.findByRole('list', { name: '节点列表' }));
  const host = await list.findByRole('button', { name: /^当前 KeeCo 服务/ });
  expect(list.getAllByRole('listitem')[0]).toBe(host.closest('li'));
  const downstream = within(await list.findByRole('list', { name: '下游设备' }));
  const device = downstream.getByRole('button', { name: /^工作站/ });
  const row = device.closest('li')!;
  expect(row.textContent).toContain('已授权');
  expect(row.textContent).toContain('HTTPS · JSON');
  expect(list.queryByRole('list', { name: '上游服务' })).toBeNull();
  expect(list.queryByRole('list', { name: '对等设备' })).toBeNull();
  device.focus();
  await user.keyboard('{Enter}');
  expect(await within(row).findByText('此实体尚未提供群目录。')).toBeTruthy();
  expectNoDetails();
  const details = within(row).getByRole('button', { name: '节点详情' });
  details.focus();
  await user.keyboard('{Enter}');
  await user.click(await screen.findByRole('button', { name: '关闭详情' }));
  await waitFor(() => expect(document.activeElement).toBe(details));
  expectNoDetails();
});

it('creates and edits groups inside their entity and navigates the same hierarchy from the keyboard', async () => {
  const user = userEvent.setup();
  const groups: StarmapAgentGroup[] = [];
  vi.mocked(apiRequest).mockImplementation(async (url, options) => {
    if (url.endsWith('/lan/status')) return status;
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url === path + '/group-1' && options?.method === 'PATCH') {
      expect(options.body).toEqual({
        name: '资料研究组',
        version: 1,
        memberIds: [member.id],
        previousMemberIds: [member.id]
      });
      const group = { ...groups[0]!, name: '资料研究组', version: 2 };
      groups[0] = group;
      return { group };
    }
    if (url === path) {
      if (options?.method === 'POST') {
        expect(options.body).toEqual({ name: '研究组', memberIds: [member.id] });
        const group = { id: 'group-1', name: '研究组', version: 1, members: [member] };
        groups.push(group);
        return { group };
      }
      return { groups: [...groups], candidates: [member], canManage: true };
    }
    throw new Error(url);
  });
  show();
  const graph = within(await screen.findByRole('group', { name: '节点拓扑' }));
  const root = await graph.findByLabelText(/查看节点 本机/);
  expect(root.getAttribute('aria-expanded')).toBe('false');
  expectNoDetails();
  expect(graph.queryByRole('button', { name: '新建智能体群' })).toBeNull();
  fireEvent.click(root);
  const entity = within(await graph.findByRole('group', { name: '本机' }));
  expect(await entity.findByText('暂无可见的智能体群。')).toBeTruthy();
  fireEvent.click(await entity.findByRole('button', { name: '新建智能体群' }));
  const dialog = within(screen.getByRole('dialog', { name: '新建智能体群' }));
  fireEvent.change(dialog.getByRole('textbox', { name: '群名称' }), {
    target: { value: '研究组' }
  });
  fireEvent.click(dialog.getByRole('switch', { name: '资料助手' }));
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  const group = await graph.findByLabelText(/查看节点 研究组/);
  expect(group.getAttribute('aria-expanded')).toBe('true');
  const branch = within(entity.getByRole('group', { name: '研究组' }));
  const agent = await branch.findByLabelText(/查看节点 资料助手/);
  expect(branch.getByRole('button', { name: /查看与 研究组 的连接，包含智能体群/ })).toBeTruthy();
  const membership = branch.getByRole('button', { name: /查看与 资料助手 的连接，包含成员/ });
  membership.focus();
  await user.keyboard(' ');
  expect(membership.getAttribute('aria-pressed')).toBe('true');
  await user.click(screen.getByRole('button', { name: '关闭详情' }));
  await waitFor(() => expect(document.activeElement).toBe(membership));
  fireEvent.click(agent);
  expectNoDetails();
  fireEvent.click(branch.getByRole('button', { name: '编辑智能体群' }));
  const editor = within(screen.getByRole('dialog', { name: '编辑智能体群' }));
  fireEvent.change(editor.getByRole('textbox', { name: '群名称' }), {
    target: { value: '资料研究组' }
  });
  fireEvent.click(editor.getByRole('button', { name: '保存' }));
  expect(await graph.findByLabelText(/查看节点 资料研究组/)).toBeTruthy();
  expectNoDetails();
  fireEvent.click(screen.getByRole('tab', { name: '列表' }));
  const list = within(screen.getByRole('list', { name: '节点列表' }));
  expect(list.getByRole('button', { name: /资料助手/ })).toBeTruthy();
  const row = list.getByRole('button', { name: /^本机/ });
  row.focus();
  await user.keyboard('{Enter}');
  expect(row.getAttribute('aria-expanded')).toBe('false');
  expect(list.queryByRole('button', { name: /资料研究组|资料助手/ })).toBeNull();
  await user.keyboard(' ');
  expect(row.getAttribute('aria-expanded')).toBe('true');
  const groupRow = await list.findByRole('button', { name: /^资料研究组/ });
  groupRow.focus();
  await user.keyboard('{Enter}');
  expect(groupRow.getAttribute('aria-expanded')).toBe('true');
  expect(list.getByRole('button', { name: /资料助手/ })).toBeTruthy();
});

it('finds an authorized member and reveals its collapsed ancestors without opening resource details', async () => {
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/lan/status')) return status;
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url === path)
      return {
        canManage: true,
        candidates: [member],
        groups: [
          { id: 'group-1', name: '研究组', version: 1, members: [member] },
          { id: 'group-2', name: '编审组', version: 1, members: [member] }
        ]
      };
    if (url.endsWith('/lan/agent-groups')) return { state: 'not-shared', groups: [] };
    throw new Error(url);
  });
  show();
  const graph = within(await screen.findByRole('group', { name: '节点拓扑' }));
  expect((await graph.findByLabelText(/查看节点 本机/)).getAttribute('aria-expanded')).toBe(
    'false'
  );
  expect(graph.queryByLabelText(/查看节点 资料助手/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查找节点' }));
  const search = within(screen.getByRole('dialog', { name: '查找节点' }));
  fireEvent.change(search.getByPlaceholderText('搜索实体、群或成员'), {
    target: { value: '资料助手' }
  });
  expect(await search.findByRole('button', { name: /资料助手.*编审组/ })).toBeTruthy();
  fireEvent.click(search.getByRole('button', { name: /资料助手.*研究组/ }));
  expect((await graph.findByLabelText(/查看节点 本机/)).getAttribute('aria-expanded')).toBe('true');
  expect(graph.getByLabelText(/查看节点 研究组/).getAttribute('aria-expanded')).toBe('true');
  expect(graph.getByLabelText(/查看节点 资料助手/)).toBeTruthy();
  expect(graph.getByLabelText(/查看节点 笔记本/)).toBeTruthy();
  expectNoDetails();
  const trail = within(screen.getByRole('navigation', { name: '浏览位置' }));
  expect(trail.getByText('资料助手').getAttribute('aria-current')).toBe('location');
  fireEvent.click(screen.getByRole('tab', { name: '列表' }));
  const list = within(screen.getByRole('list', { name: '节点列表' }));
  expect(list.getByRole('button', { name: /资料助手/ }).getAttribute('aria-pressed')).toBe('true');
  expectNoDetails();
  fireEvent.click(trail.getByRole('button', { name: '本机' }));
  expect(list.queryByRole('button', { name: /资料助手/ })).toBeNull();
  expect(list.getByRole('button', { name: /研究组/ })).toBeTruthy();
  fireEvent.click(trail.getByRole('button', { name: '网络全景' }));
  expect(list.queryByRole('button', { name: /研究组/ })).toBeNull();
  expect(list.getByRole('button', { name: /本机/ }).getAttribute('aria-expanded')).toBe('false');
});

it('shows only an explicitly shared peer directory and clears it when sharing ends', async () => {
  let shared = true;
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/lan/status')) return status;
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url === path) return { canManage: true, candidates: [], groups: [] };
    if (url.endsWith('/lan/agent-groups'))
      return shared
        ? {
            state: 'ready',
            groups: [
              { id: 'g', name: '设备组', version: 1, members: [member] },
              { id: 'empty', name: '空组', version: 1, members: [] }
            ]
          }
        : { state: 'not-shared', groups: [] };
    throw new Error(url);
  });
  show();
  const graph = within(await screen.findByRole('group', { name: '节点拓扑' }));
  expect((await graph.findByLabelText(/查看节点 笔记本/)).getAttribute('aria-expanded')).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '查找节点' }));
  const search = within(screen.getByRole('dialog', { name: '查找节点' }));
  fireEvent.change(search.getByPlaceholderText('搜索实体、群或成员'), {
    target: { value: '笔记本 资料助手' }
  });
  fireEvent.click(await search.findByRole('button', { name: /资料助手.*笔记本.*设备组/ }));
  expect(graph.getByLabelText(/查看节点 资料助手/).getAttribute('aria-pressed')).toBe('true');
  expectNoDetails();
  const empty = await graph.findByLabelText(/查看节点 空组/);
  fireEvent.click(empty);
  expect(empty.getAttribute('aria-expanded')).toBe('true');
  expect(graph.getByText('暂无可见成员。')).toBeTruthy();
  expect(await graph.findByLabelText(/查看节点 资料助手/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '编辑智能体群' })).toBeNull();
  fireEvent.click(graph.getByLabelText(/查看节点 笔记本/));
  shared = false;
  fireEvent.click(screen.getByRole('button', { name: '查找节点' }));
  const nextSearch = within(screen.getByRole('dialog', { name: '查找节点' }));
  fireEvent.change(nextSearch.getByPlaceholderText('搜索实体、群或成员'), {
    target: { value: '笔记本 资料助手' }
  });
  expect(await nextSearch.findByText('没有匹配的节点。')).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(graph.getByLabelText(/查看节点 笔记本/));
  expect(await graph.findByText('此实体尚未共享群目录。')).toBeTruthy();
  expect(graph.queryByLabelText(/查看节点 (设备组|资料助手)/)).toBeNull();
});

it('shows identically named enterprise groups under their own source and omits denied members', async () => {
  const tenants = [
    { id: 'east', name: '东区' },
    { id: 'west', name: '西区' },
    { id: 'hidden', name: '受限区' }
  ];
  const connection = {
    id: 'endpoint',
    instanceId: 'server',
    baseUrl: 'https://host.example',
    accountId: 'account',
    deviceId: 'device',
    state: 'connected',
    availability: 'available',
    enterprises: tenants
  };
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/lan/status')) return status;
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [connection] };
    if (url.endsWith('/resources/catalog'))
      return {
        agents: [],
        models: [
          {
            id: 'research-model',
            name: '研究模型',
            source: { ...tenants[0]!, kind: 'organization' }
          }
        ],
        agentGroups: [...tenants, { id: 'former', name: '前企业' }].map((source) => ({
          id: 'group',
          name: '研发',
          version: 1,
          source: { ...source, kind: 'organization' },
          members: [{ id: 'assistant', name: source.name + '助手' }]
        })),
        enterpriseCatalog: { agentGroups: { denied: ['hidden'] } }
      };
    throw new Error(url);
  });
  show();
  const graph = within(await screen.findByRole('group', { name: '节点拓扑' }));
  const upstream = await graph.findByLabelText(/查看节点 东区 · 西区/);
  expectNoDetails();
  expect(screen.queryByRole('region', { name: '资源供给' })).toBeNull();
  fireEvent.click(upstream);
  expectNoDetails();
  const east = await graph.findByLabelText(/查看节点 东区 · 研发/);
  expect(graph.getByLabelText(/查看节点 西区 · 研发/)).toBeTruthy();
  expect(graph.queryByLabelText(/查看节点 受限区 · 研发/)).toBeNull();
  expect(graph.queryByLabelText(/查看节点 前企业 · 研发/)).toBeNull();
  fireEvent.click(east);
  expect(await graph.findByLabelText(/查看节点 东区助手/)).toBeTruthy();
  expect(graph.queryByLabelText(/查看节点 西区助手/)).toBeNull();
  expect(screen.queryByRole('button', { name: '编辑智能体群' })).toBeNull();
  expectNoDetails();
  const entity = within(graph.getByRole('group', { name: /东区 · 西区/ }));
  const detailsButton = entity.getByRole('button', { name: '节点详情' });
  detailsButton.focus();
  await userEvent.keyboard('{Enter}');
  const supply = within(await screen.findByRole('region', { name: '资源供给' }));
  expect(supply.getByRole('heading', { name: '东区 向 本机 提供' })).toBeTruthy();
  fireEvent.click(supply.getByLabelText('模型 · 1 项'));
  expect(supply.getByText('研究模型')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
  await waitFor(() => expect(document.activeElement).toBe(detailsButton));
  expectNoDetails();
});

it('opens authorized group details from the devices list and preserves the view on return', async () => {
  const user = userEvent.setup();
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    if (url.endsWith('/lan/status')) return { ...status, pairs: [] };
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url === path)
      return {
        canManage: true,
        candidates: [member],
        groups: [{ id: 'research', name: '检索协作组', version: 2, members: [member] }]
      };
    throw new Error(url);
  });
  show(true, true);
  await user.click(await screen.findByRole('tab', { name: '列表' }));
  await user.click(await screen.findByRole('button', { name: /检索协作组.*1 位成员/ }));
  const details = within(await screen.findByRole('complementary', { name: '节点详情' }));
  expect(details.getByRole('button', { name: '资料助手' })).toBeTruthy();
  await user.click(details.getByRole('button', { name: '删除智能体群' }));
  const confirm = within(screen.getByRole('dialog', { name: '删除智能体群' }));
  expect(confirm.getByText('检索协作组')).toBeTruthy();
  await user.click(confirm.getByRole('button', { name: '取消' }));
  await user.click(screen.getByRole('button', { name: '返回链图' }));
  expect(screen.getByRole('tab', { name: '列表', selected: true })).toBeTruthy();
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url.endsWith('/remove'))).toBe(false);
});

it('shows only active grants in management, keeps past connections and scopes a diagnostic check to the current pairing', async () => {
  const user = userEvent.setup();
  let request: unknown;
  vi.mocked(apiRequest).mockImplementation(async (url, options) => {
    if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
    if (url.endsWith('/lan/status'))
      return {
        ...status,
        listener: 'listening',
        endpoint: 'https://127.0.0.1',
        pairs: [
          {
            ...status.pairs[0],
            grants: [
              { revoked: true, expiresAt: '2099-01-01T00:00:00Z' },
              { revoked: false, expiresAt: '2020-01-01T00:00:00Z' },
              { revoked: false, expiresAt: '2099-01-01T00:00:00Z' }
            ]
          },
          {
            ...status.pairs[0],
            id: 'old',
            label: '旧设备',
            peerDeviceId: 'old-peer',
            state: 'revoked'
          }
        ]
      };
    if (url.endsWith('/lan/check-connection')) {
      request = options?.body;
      return {};
    }
    throw new Error(url);
  });
  show();
  await user.click(await screen.findByRole('button', { name: '管理连接' }));
  const row = await screen.findByRole('row', { name: /笔记本/ });
  expect(within(row).getByRole('cell', { name: '1' })).toBeTruthy();
  expect(screen.getByRole('row', { name: /旧设备.*已撤销/ })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '网络诊断' }));
  expect(screen.queryByText('旧设备')).toBeNull();
  await user.click(screen.getByRole('button', { name: '检测连接' }));
  await waitFor(() => expect(request).toEqual({ pairingId: 'pair' }));
  await user.click(screen.getByRole('button', { name: '返回全景拓扑' }));
  expect(screen.getByRole('tab', { name: '拓扑图', selected: true })).toBeTruthy();
});
