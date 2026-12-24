import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { PluginConnectionOverview } from '@keeco/components/advanced/market/PluginAccountRow';
import { MemoryRouter } from 'react-router-dom';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiCommand, apiGet, apiRequest, apiResponse } from '@keeco/shared/api/client';
import type * as dialogs from '@keeco/plugins/connections/client/GenericConnectionDialog';
import {
  pluginPublicActions,
  releasePluginDeclaration,
  type ConnectionIndexView,
  type FeishuPermissionReport
} from '@keeco/contracts';
import { readHostBundle } from '@keeco/plugins/composition/portable';
import {
  feishuCatalogDetail,
  FeishuPluginPermissions
} from '@keeco/plugins/feishu/client/catalogDetail';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: { kind: 'local-owner', accountId: 'account', tenantId: 'tenant', id: 'member' }
  })
}));
vi.mock('@keeco/plugins/feishu/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/feishu/client')>()),
  FeishuConnectionDialog: ({ renewAccount }: { renewAccount: { id: string } }) => (
    <div role="dialog">{renewAccount.id}</div>
  )
}));
vi.mock('@keeco/shared/api/client', () => ({
  apiCommand: vi.fn(),
  apiGet: vi.fn(),
  apiRequest: vi.fn(),
  apiResponse: vi.fn(),
  apiErrorFromResponse: vi.fn()
}));
const connectionDialog = vi.hoisted(() => ({
  actual: undefined as typeof dialogs.GenericConnectionDialog | undefined
}));
vi.mock('@keeco/plugins/connections/client/GenericConnectionDialog', () => ({
  GenericConnectionDialog: (props: ComponentProps<typeof dialogs.GenericConnectionDialog>) =>
    connectionDialog.actual ? <connectionDialog.actual {...props} /> : <DialogProbe {...props} />
}));
function DialogProbe(props: ComponentProps<typeof dialogs.GenericConnectionDialog>) {
  return (
    <>
      <output
        data-app={props.appId}
        data-web={props.autoOpenAuthorization}
        data-setup={props.allowAppSetup}
        data-retain={props.includeGrantedScopes}
      >
        {props.connectionId} {props.requestedScopes.join(' ')}
      </output>
      <button
        onClick={() => props.onConnected?.({ connectionId: 'user-1' } as ConnectionIndexView)}
      >
        模拟飞书确认
      </button>
      {!props.connectionId && !props.appId && (
        <button onClick={props.onAppMissing}>模拟缺少应用登记</button>
      )}
    </>
  );
}
beforeEach(() => {
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  connectionDialog.actual = undefined;
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const declaration = releasePluginDeclaration((await readHostBundle('feishu')).supply);
if (declaration?.specVersion !== '1.1') throw Error('Expected the published Feishu declaration');
const pkg = {
  packageKey: '@keeco/plugins/feishu',
  packageId: 'feishu',
  originalVersion: '1',
  digest: 'release',
  components: [],
  calendarSource: 'calendar-source',
  publicActions: pluginPublicActions(declaration.capabilities, declaration.publicActions),
  declaredCapabilities: declaration.capabilities,
  capabilityGroups: declaration.capabilityGroups
};
function show(withSources = false, withCapabilities = false, route?: string) {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <MemoryRouter initialEntries={[route ?? '/']}>
        <PluginConnectionOverview.Provider
          value={route ? { scope: '飞书账号', permission: '' } : null}
        >
          <QueryClientProvider client={new QueryClient()}>
            <FeishuPluginPermissions
              installationId="installed"
              pkg={pkg}
              renderCapabilities={withCapabilities ? (groups) => groups?.join(' ') : undefined}
              resourceControls={
                withSources
                  ? { Actions: () => <span>选择来源</span>, Settings: () => null }
                  : undefined
              }
            />
          </QueryClientProvider>
        </PluginConnectionOverview.Provider>
      </MemoryRouter>
    </ConfigProvider>
  );
}
async function showManagement() {
  show();
  fireEvent.click(await screen.findByRole('button', { name: /^(管理连接|查看权限)$/ }));
}
async function confirmReview() {
  fireEvent.click(await screen.findByRole('button', { name: '前往授权' }));
}
function mockDesktopFocus() {
  const focusWindow = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn(), focusWindow });
  return focusWindow;
}
const identity = { id: 'user-1', kind: 'user', label: '张明' };
const app = { id: 'app-1', kind: 'app', label: '企业机器人' };
const base = {
  identities: [identity, app],
  selectedId: identity.id,
  account: { label: identity.label, status: 'active', scopes: ['calendar:calendar:read'] },
  userBinding: {
    connectionId: identity.id,
    appId: 'client',
    authMethod: 'device-code',
    grantedScopes: ['calendar:calendar:read']
  }
};
const mcpGroups = pkg.capabilityGroups?.filter((group) => group.id.startsWith('mcp-')) ?? [];
function mcpTitle(id: string) {
  return mcpGroups.find((group) => group.id === id)!.title;
}
function mcpReport(scopes: string[], disabledModules = mcpGroups.map((group) => group.id)) {
  return {
    ...base,
    account: { ...base.account, scopes, disabledModules },
    userBinding: { ...base.userBinding, grantedScopes: scopes }
  };
}

function showCatalog(
  renderCapabilities: (groups?: readonly string[]) => string | undefined,
  enabledId?: string
) {
  const detail = feishuCatalogDetail({
    pkg: { ...pkg, hostKey: 'feishu' },
    serverIds: [],
    matchingIds: [],
    installed: !!enabledId,
    enabledId,
    active: !!enabledId,
    localOwner: true,
    management: false,
    manageAccounts: false,
    busy: false,
    onInstall: vi.fn(),
    onManage: vi.fn(),
    hostAccountConnection: null,
    renderCapabilities
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>{detail?.accounts}</QueryClientProvider>
    </MemoryRouter>
  );
}

it('keeps the account card focused on permissions and connection management', async () => {
  vi.mocked(apiGet).mockResolvedValue(mcpReport([]));
  showCatalog(vi.fn(), 'installed');
  const manage = await screen.findByRole('button', { name: '管理连接' });
  expect(screen.getByRole('button', { name: '管理权限' })).toBeTruthy();
  expect(screen.queryByRole('tab')).toBeNull();
  fireEvent.click(manage);
  fireEvent.click(await screen.findByRole('button', { name: '功能设置' }));
  expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
    '预读与预审',
    '文档与资料',
    '日历与待办',
    '工具权限'
  ]);
  expect(screen.queryByRole('button', { name: '管理 MCP 权限' })).toBeNull();
});

it('shows the Feishu MCP actions together without requesting credentials or contacting Feishu', async () => {
  const renderCapabilities = vi.fn((groups?: readonly string[]) => groups?.join(' '));
  showCatalog(renderCapabilities);
  fireEvent.click(screen.getByRole('button', { name: /飞书 MCP/ }));
  const modal = await screen.findByRole('dialog', { name: '飞书 MCP' });
  expect(modal.textContent).toContain('使用前会核对账号授权和可用工具。');
  expect(renderCapabilities).toHaveBeenCalledWith(mcpGroups.map((group) => group.id));
  expect(apiGet).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('requires personal account consent before offering MCP operations', async () => {
  vi.mocked(apiGet).mockResolvedValue({ identities: [app], selectedId: app.id, account: null });
  await showManagement();
  const name = mcpTitle('mcp-people');
  expect(screen.getByRole('switch', { name }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '查看' + name + '详情' }));
  const details = within(await screen.findByRole('dialog', { name }));
  expect(details.queryByRole('button', { name: /授权「/ })).toBeNull();
  expect(
    details
      .getAllByRole('definition')
      .map((node) => node.textContent)
      .join(' ')
  ).not.toMatch(/inputSchema|arguments/);
  fireEvent.click(details.getByRole('button', { name: '连接账号' }));
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe('offline_access');
  expect(apiRequest).not.toHaveBeenCalled();
});

it('opens just the MCP permissions from the feature card and returns to the full list', async () => {
  vi.mocked(apiGet).mockResolvedValue(mcpReport([]));
  show(false, true);
  await screen.findByRole('button', { name: '管理连接' });
  fireEvent.click(screen.getByRole('button', { name: /飞书 MCP/ }));
  const feature = await screen.findByRole('dialog', { name: '飞书 MCP' });
  fireEvent.click(within(feature).getByRole('button', { name: '管理 MCP 权限' }));
  const permissions = within(await screen.findByRole('region', { name: 'MCP 权限' }));
  expect(screen.queryByRole('region', { name: '功能' })).toBeNull();
  expect(screen.queryByRole('button', { name: '连接另一个账号' })).toBeNull();
  expect(permissions.queryByRole('tab', { name: /开放工具/ })).toBeNull();
  expect(permissions.getAllByRole('switch')).toHaveLength(mcpGroups.length);
  expect(permissions.queryByRole('switch', { name: '日历访问权限' })).toBeNull();
  fireEvent.click(permissions.getByRole('button', { name: '全部权限' }));
  expect(screen.getByRole('switch', { name: '日历访问权限' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '连接另一个账号' })).toBeTruthy();
  expect(window.open).not.toHaveBeenCalled();
});

it.each([
  ['mcp-people', '搜索同事', 'contact:user:search'],
  ['mcp-chats', '搜索群聊', 'im:chat:read'],
  ['mcp-calendar-writing', '创建日程', 'calendar:calendar.event:create'],
  ['mcp-documents', '搜索云文档与知识库', 'wiki:wiki:readonly'],
  ['mcp-messages', '读取单聊消息', 'im:message.p2p_msg:get_as_user im:message:readonly'],
  ['mcp-messages', '读取群聊消息', 'im:message.group_msg:get_as_user im:message:readonly'],
  ['mcp-messages-writing', '发送飞书文本消息', 'im:message im:message.send_as_user'],
  ['mcp-writing', '添加文档评论', 'docs:document.comment:create']
])(
  'requests only the missing scopes for one %s operation, then enables that module',
  async (module, title, scope) => {
    const existing = ['search:docs:read', 'docx:document:readonly'];
    vi.mocked(apiGet).mockResolvedValue(mcpReport(existing));
    await showManagement();
    const name = mcpTitle(module);
    const toggle = screen.getByRole('switch', { name });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    const details = within(await screen.findByRole('dialog', { name }));
    const action = '授权「' + title + '」';
    fireEvent.click(details.getByRole('button', { name: action }));
    const review = await screen.findByRole('dialog', { name: action });
    expect(review.textContent).toContain(identity.label);
    expect(review.textContent).toContain('一并启用');
    if (module === 'mcp-messages-writing')
      expect(review.textContent).toContain('以当前飞书账号向指定收件人或群聊发送消息');
    else if (module.endsWith('-writing')) expect(review.textContent).toContain('创建或修改内容');
    expect(apiRequest).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole('button', { name: '前往授权' }));
    const request = await screen.findByRole('status');
    expect(request.textContent?.trim().split(/\s+/).sort()).toEqual(
      ['user-1', ...scope.split(' '), 'offline_access'].sort()
    );
    expect(request.getAttribute('data-retain')).toBe('true');
    expect(apiRequest).not.toHaveBeenCalled();
    vi.mocked(apiGet).mockResolvedValue(mcpReport([...existing, ...scope.split(' ')]));
    fireEvent.click(screen.getByRole('button', { name: '模拟飞书确认' }));
    await waitFor(() =>
      expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
        method: 'PATCH',
        body: { connectionId: identity.id, module, enabled: true }
      })
    );
    expect(apiRequest).toHaveBeenCalledTimes(1);
  }
);

const catalogTool = {
  id: 'mcp-catalog-calendar-event-patch',
  serviceTitle: '日历',
  service: 'calendar',
  name: 'calendar.v4.calendarEvent.patch',
  title: '调整会议时间',
  scopes: [['calendar:calendar.event:update'], ['calendar:calendar']],
  risk: 'write'
};
async function showMcpCatalog(
  report: ReturnType<typeof mcpReport> &
    Pick<FeishuPermissionReport, 'mcpAuto' | 'mcpCatalogStatus'> & {
      mcpCatalog: (typeof catalogTool)[];
    }
) {
  vi.mocked(apiGet).mockResolvedValue(report);
  show(false, true);
  await screen.findByRole('button', { name: '管理连接' });
  const card = screen.getByRole('button', { name: /飞书 MCP/ });
  expect(card.textContent).toContain(`/ ${report.mcpCatalog.length} 项可调用`);
  fireEvent.click(screen.getByRole('button', { name: '管理 MCP 权限' }));
  return within(await screen.findByRole('region', { name: 'MCP 权限' }));
}

it('reviews automatic access once for the active account and follows the returned grants and exceptions', async () => {
  const blocked = {
    ...catalogTool,
    id: 'mcp-catalog-delete',
    name: 'calendar.event.delete',
    title: '删除日程',
    risk: 'high-risk-write'
  };
  const scopes = ['calendar:calendar', 'contact:user:search'];
  const catalog = [catalogTool, blocked];
  const initial = {
    ...mcpReport(scopes, [catalogTool.id, blocked.id]),
    mcpCatalog: catalog,
    mcpAuto: false,
    mcpCatalogStatus: { source: 'builtin' as const }
  };
  const list = await showMcpCatalog(initial);
  const name = '按飞书授权自动使用';
  expect(list.getByText(/内置目录/)).toBeTruthy();
  fireEvent.click(list.getByRole('switch', { name, checked: false }));
  const review = await screen.findByRole('dialog', { name: '为「张明」开启自动使用？' });
  expect(review.textContent).toContain('高风险写入');
  expect(review.textContent).toContain('手动停用的工具保持停用');
  expect(review.textContent).toContain('不会申请新的飞书权限');
  expect(review.textContent).toContain('定期匿名检查 GitHub');
  expect(apiRequest).not.toHaveBeenCalled();
  vi.mocked(apiRequest).mockImplementationOnce(async () => {
    vi.mocked(apiGet).mockResolvedValue({
      ...mcpReport(scopes, [blocked.id]),
      mcpCatalog: catalog,
      mcpAuto: true,
      mcpCatalogStatus: { source: 'online', checkedAt: '2026-12-16T09:00:00Z' }
    });
  });
  fireEvent.click(within(review).getByRole('button', { name: '开启自动使用' }));
  const toggle = await list.findByRole('switch', { name, checked: true });
  expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
    method: 'PATCH',
    body: { connectionId: identity.id, module: 'mcp-auto', enabled: true }
  });
  expect(list.getByText(/目录已同步/)).toBeTruthy();
  expect(list.getByTitle(/上次同步 .*2026/).getAttribute('datetime')).toBe('2026-12-16T09:00:00Z');
  expect(list.getByText(catalogTool.title).closest('li')?.textContent).toContain('可调用');
  expect(list.getByText(blocked.title).closest('li')?.textContent).toContain('已停用');
  vi.mocked(apiRequest).mockImplementationOnce(async () => {
    vi.mocked(apiGet).mockResolvedValue({ ...initial, mcpCatalogStatus: { source: 'cached' } });
  });
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByRole('button', { name: '关闭自动使用' }));
  await list.findByRole('switch', { name, checked: false });
  expect(list.getByText(/缓存目录/)).toBeTruthy();
  expect(list.getByText(catalogTool.title).closest('li')?.textContent).toContain('已停用');
  fireEvent.click(list.getByRole('tab', { name: /常用分组/ }));
  expect(list.getByRole('switch', { name: mcpTitle('mcp-people'), checked: true })).toBeTruthy();
  expect(apiRequest).toHaveBeenLastCalledWith(expect.stringContaining('/feishu-permissions'), {
    method: 'PATCH',
    body: { connectionId: identity.id, module: 'mcp-auto', enabled: false }
  });
  expect(apiRequest).toHaveBeenCalledTimes(2);
  expect(window.open).not.toHaveBeenCalled();
});

it('requires a new review if the Feishu binding changes before automatic access is confirmed', async () => {
  const initial = { ...mcpReport([]), mcpAuto: false, mcpCatalog: [catalogTool] };
  const list = await showMcpCatalog(initial);
  fireEvent.click(list.getByRole('switch', { name: '按飞书授权自动使用' }));
  vi.mocked(apiGet).mockResolvedValue({
    ...initial,
    userBinding: { ...initial.userBinding, appId: 'other-app' }
  });
  fireEvent.click(await screen.findByRole('button', { name: '开启自动使用' }));
  expect((await screen.findByRole('alert')).textContent).toContain('授权状态已变化');
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('asks for missing scopes in automatic mode without creating a separate opt-in', async () => {
  const report = { ...mcpReport([], []), mcpAuto: true, mcpCatalog: [catalogTool] };
  const list = await showMcpCatalog(report);
  fireEvent.click(list.getByRole('button', { name: '查看调整会议时间详情' }));
  const review = within(await screen.findByRole('dialog', { name: '授权「调整会议时间」' }));
  expect(review.getByRole('button', { name: '从自动使用中排除「调整会议时间」' })).toBeTruthy();
  expect(review.getByText(/使用相同权限的其他 MCP 工具也会自动可用/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '模拟飞书确认' })).toBeNull();
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 calendar:calendar.event:update offline_access'
  );
  vi.mocked(apiGet).mockResolvedValue({
    ...report,
    ...mcpReport(['calendar:calendar.event:update'], [])
  });
  fireEvent.click(screen.getByRole('button', { name: '模拟飞书确认' }));
  await waitFor(() =>
    expect(list.getByText(catalogTool.title).closest('li')?.textContent).toContain('可调用')
  );
  expect(apiRequest).not.toHaveBeenCalled();
});

it('keeps the current catalog page and search when switching to common groups and back', async () => {
  const extra = Array.from({ length: 8 }, (_, index) => ({
    ...catalogTool,
    id: 'mcp-catalog-read-' + index,
    title: '云盘工具 ' + index,
    serviceTitle: '云空间',
    service: 'drive',
    name: 'drive.action' + index,
    risk: 'read',
    scopes: [['drive:drive:readonly']]
  }));
  const list = await showMcpCatalog({
    ...mcpReport(['drive:drive:readonly'], [catalogTool.id, extra[1]!.id]),
    mcpCatalog: [...extra, catalogTool]
  });
  expect(list.getByRole('tab', { name: /开放工具/, selected: true })).toBeTruthy();
  expect(list.getByText(/7 \/ 9 项可调用/)).toBeTruthy();
  expect(list.queryByRole('switch', { name: mcpTitle('mcp-people') })).toBeNull();
  expect(list.getByText('云盘工具 0').closest('li')?.textContent).toContain('可调用');
  expect(list.getByText('云盘工具 1').closest('li')?.textContent).toContain('已停用');
  expect(list.queryByText(catalogTool.title)).toBeNull();
  fireEvent.click(list.getByRole('button', { name: '下一页' }));
  fireEvent.click(list.getByRole('tab', { name: /常用分组/ }));
  expect(list.getByRole('switch', { name: mcpTitle('mcp-people') })).toBeTruthy();
  fireEvent.click(list.getByRole('tab', { name: /开放工具/ }));
  expect(list.getByText(catalogTool.title).closest('li')?.textContent).toContain('待授权');
  const search = () => list.getByRole('textbox', { name: '搜索工具、业务领域或权限' });
  fireEvent.change(search(), { target: { value: '云空间 drive action1' } });
  fireEvent.click(list.getByRole('tab', { name: /常用分组/ }));
  fireEvent.click(list.getByRole('tab', { name: /开放工具/ }));
  expect(list.getByDisplayValue('云空间 drive action1')).toBe(search());
  expect(list.getByText('云盘工具 1')).toBeTruthy();
  expect(list.queryByText('云盘工具 0')).toBeNull();
  fireEvent.change(search(), { target: { value: 'calendar:calendar.event:update' } });
  expect(list.getByText(catalogTool.title)).toBeTruthy();
  expect(list.queryByText('云盘工具 1')).toBeNull();
  fireEvent.click(list.getByRole('button', { name: /收\s*起/ }));
  expect(screen.queryByRole('region', { name: 'MCP 权限' })).toBeNull();
  expect(screen.getByRole('button', { name: /飞书 MCP/ })).toBeTruthy();
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('requests the missing scope for one catalog tool and enables just that operation', async () => {
  const tool = {
    ...catalogTool,
    scopes: [['calendar:calendar:read', 'calendar:calendar.event:update'], ['calendar:calendar']]
  };
  const granted = ['calendar:calendar:read'];
  const list = await showMcpCatalog({ ...mcpReport(granted, [tool.id]), mcpCatalog: [tool] });
  fireEvent.click(list.getByRole('button', { name: '查看调整会议时间详情' }));
  const review = await screen.findByRole('dialog', { name: '授权「调整会议时间」' });
  expect(review.textContent).toContain('仅为「张明」启用此工具');
  expect(review.textContent).toContain('创建或修改');
  expect(review.textContent).toContain('calendar:calendar.event:update');
  expect(review.textContent).not.toContain('一并启用');
  expect(apiRequest).not.toHaveBeenCalled();
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 calendar:calendar.event:update offline_access'
  );
  vi.mocked(apiGet).mockResolvedValue({
    ...mcpReport([...granted, 'calendar:calendar.event:update'], [tool.id]),
    mcpCatalog: [tool]
  });
  fireEvent.click(screen.getByRole('button', { name: '模拟飞书确认' }));
  await waitFor(() =>
    expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
      method: 'PATCH',
      body: { connectionId: 'user-1', module: tool.id, enabled: true }
    })
  );
  expect(apiRequest).toHaveBeenCalledTimes(1);
});

it('separately reviews high-risk tools even with a prior Feishu grant, then supports revocation for this account', async () => {
  const tool = {
    ...catalogTool,
    id: 'mcp-catalog-file-delete',
    title: '删除文件',
    name: 'drive.v1.file.delete',
    service: 'drive',
    risk: 'high-risk-write',
    scopes: [['drive:drive']]
  };
  const list = await showMcpCatalog({
    ...mcpReport(['drive:drive'], [tool.id]),
    mcpCatalog: [tool]
  });
  const row = list.getByText(tool.title).closest('li')!;
  expect(row.textContent).toContain('高风险写入');
  expect(row.textContent).not.toContain(tool.name);
  expect(within(row).getAllByRole('button')).toHaveLength(1);
  fireEvent.click(list.getByRole('button', { name: '查看删除文件详情' }));
  const review = await screen.findByRole('dialog', { name: '启用「删除文件」' });
  expect(review.textContent).toContain('高风险写入');
  expect(review.textContent).toContain('删除数据');
  expect(review.textContent).toContain(tool.name);
  expect(apiRequest).not.toHaveBeenCalled();
  vi.mocked(apiRequest).mockImplementationOnce(async () => {
    vi.mocked(apiGet).mockResolvedValue({ ...mcpReport(['drive:drive'], []), mcpCatalog: [tool] });
  });
  fireEvent.click(within(review).getByRole('button', { name: '在 KeeCo 启用' }));
  await waitFor(() =>
    expect(list.getByText(tool.title).closest('li')?.textContent).toContain('可调用')
  );
  fireEvent.click(list.getByRole('button', { name: '查看删除文件详情' }));
  const detail = await screen.findByRole('dialog', { name: tool.title });
  expect(detail.textContent).toContain(tool.name);
  expect(detail.textContent).toContain('drive:drive');
  expect(apiRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(within(detail).getByRole('button', { name: '停用「删除文件」' }));
  const revoke = await screen.findByRole('dialog', { name: '在 KeeCo 中停用删除文件？' });
  expect(revoke.textContent).toContain('其他工具的设置不变');
  expect(apiRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(within(revoke).getByRole('button', { name: '仅在 KeeCo 停用' }));
  await waitFor(() => expect(apiRequest).toHaveBeenCalledTimes(2));
  expect(apiRequest).toHaveBeenLastCalledWith(expect.stringContaining('/feishu-permissions'), {
    method: 'PATCH',
    body: { connectionId: 'user-1', module: tool.id, enabled: false }
  });
  expect(window.open).not.toHaveBeenCalled();
});

it('never applies a stale tool review to a changed catalog', async () => {
  const initial = mcpReport(['calendar:calendar'], [catalogTool.id]);
  const list = await showMcpCatalog({ ...initial, mcpCatalog: [catalogTool] });
  fireEvent.click(list.getByRole('button', { name: '查看调整会议时间详情' }));
  vi.mocked(apiGet).mockResolvedValue({
    ...initial,
    mcpCatalog: [{ ...catalogTool, risk: 'high-risk-write' }]
  });
  fireEvent.click(await screen.findByRole('button', { name: '在 KeeCo 启用' }));
  expect((await screen.findByRole('alert')).textContent).toContain('授权状态已变化');
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('checks the catalog again after consent and never restores a tool that has disappeared', async () => {
  const list = await showMcpCatalog({
    ...mcpReport([], [catalogTool.id]),
    mcpCatalog: [catalogTool]
  });
  fireEvent.click(list.getByRole('button', { name: '查看调整会议时间详情' }));
  await confirmReview();
  const complete = await screen.findByRole('button', { name: '模拟飞书确认' });
  vi.mocked(apiGet).mockResolvedValue({
    ...mcpReport(['calendar:calendar.event:update'], [catalogTool.id]),
    mcpCatalog: []
  });
  fireEvent.click(complete);
  expect((await screen.findByRole('alert')).textContent).toContain('授权状态已变化');
  expect(apiRequest).not.toHaveBeenCalled();
});

it('can locally disable a previously enabled operation even after Feishu revokes its scope', async () => {
  const list = await showMcpCatalog({ ...mcpReport([], []), mcpCatalog: [catalogTool] });
  expect(list.getByText(catalogTool.title).closest('li')?.textContent).toContain('待授权');
  fireEvent.click(list.getByRole('button', { name: '查看调整会议时间详情' }));
  const review = await screen.findByRole('dialog', { name: '授权「调整会议时间」' });
  fireEvent.click(within(review).getByRole('button', { name: '停用「调整会议时间」' }));
  const revoke = await screen.findByRole('dialog', { name: '在 KeeCo 中停用调整会议时间？' });
  fireEvent.click(within(revoke).getByRole('button', { name: '仅在 KeeCo 停用' }));
  await waitFor(() =>
    expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
      method: 'PATCH',
      body: { connectionId: 'user-1', module: catalogTool.id, enabled: false }
    })
  );
  expect(window.open).not.toHaveBeenCalled();
});

it('allows a direct-message reader to add group history without requesting direct messages again', async () => {
  vi.mocked(apiGet).mockResolvedValue(
    mcpReport(['im:message:readonly', 'im:message.p2p_msg:get_as_user'], [])
  );
  await showManagement();
  const name = mcpTitle('mcp-messages');
  fireEvent.click(screen.getByRole('button', { name: '查看' + name + '详情' }));
  const details = within(await screen.findByRole('dialog', { name }));
  expect(details.getByText(/已授权 1\/2 项/)).toBeTruthy();
  expect(details.getByText('读取单聊消息').closest('dt')?.textContent).toContain('已授权');
  fireEvent.click(details.getByRole('button', { name: '授权「读取群聊消息」' }));
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 im:message.group_msg:get_as_user offline_access'
  );
  expect(apiRequest).not.toHaveBeenCalled();
});

it('does not infer MCP consent from existing Feishu grants and previews shared operations on re-enable', async () => {
  const scopes = ['search:docs:read', 'wiki:wiki:readonly'];
  vi.mocked(apiGet).mockResolvedValue(mcpReport(scopes));
  await showManagement();
  const name = mcpTitle('mcp-documents');
  const toggle = screen.getByRole('switch', { name });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  const details = within(await screen.findByRole('dialog', { name }));
  expect(details.queryByText('已授权')).toBeNull();
  const label = '启用「列出知识库文档」';
  fireEvent.click(details.getByRole('button', { name: label }));
  const review = await screen.findByRole('dialog', { name: label });
  expect(review.textContent).toContain('搜索云文档与知识库');
  expect(review.textContent).not.toContain('下载文档素材');
  expect(apiRequest).not.toHaveBeenCalled();
  vi.mocked(apiRequest).mockImplementationOnce(async () => {
    vi.mocked(apiGet).mockResolvedValue(mcpReport(scopes, ['mcp-people', 'mcp-writing']));
  });
  fireEvent.click(within(review).getByRole('button', { name: '在 KeeCo 启用' }));
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(toggle.closest('li')?.textContent).toContain('已授权 2/5 项');
  expect(window.open).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('keeps MCP writing off if the selected permission was not granted', async () => {
  vi.mocked(apiGet).mockResolvedValue(
    mcpReport(['docx:document:create', 'docx:document:write_only'])
  );
  await showManagement();
  const name = mcpTitle('mcp-writing');
  fireEvent.click(screen.getByRole('switch', { name }));
  const details = within(await screen.findByRole('dialog', { name }));
  const action = '授权「更新云文档」';
  fireEvent.click(details.getByRole('button', { name: action }));
  const review = await screen.findByRole('dialog', { name: action });
  expect(review.textContent).toContain('创建云文档');
  expect(review.textContent).not.toContain('添加文档评论');
  fireEvent.click(within(review).getByRole('button', { name: '前往授权' }));
  fireEvent.click(await screen.findByRole('button', { name: '模拟飞书确认' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '模拟飞书确认' })).toBeNull());
  expect((await screen.findByRole('alert')).textContent).toContain('请重新授权');
  expect(apiRequest).not.toHaveBeenCalled();
});

it('requires a new review if the Feishu binding changes before enabling a covered MCP operation', async () => {
  const initial = mcpReport(['contact:user:search']);
  vi.mocked(apiGet).mockResolvedValue(initial);
  await showManagement();
  const name = mcpTitle('mcp-people');
  fireEvent.click(screen.getByRole('switch', { name }));
  const details = within(await screen.findByRole('dialog', { name }));
  fireEvent.click(details.getByRole('button', { name: '启用「搜索同事」' }));
  vi.mocked(apiGet).mockResolvedValue({
    ...initial,
    userBinding: { ...initial.userBinding, connectionId: 'different-person' }
  });
  fireEvent.click(await screen.findByRole('button', { name: '在 KeeCo 启用' }));
  expect((await screen.findByRole('alert')).textContent).toContain('授权状态已变化');
  expect(screen.getByRole('switch', { name }).hasAttribute('disabled')).toBe(true);
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('shows an active load, then offers a retry when reading the account fails while offline', async () => {
  onlineManager.setOnline(false);
  let rejectRead!: (reason: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    rejectRead = reject;
  });
  vi.mocked(apiGet)
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ identities: [], selectedId: null, account: null });
  show();

  expect(apiGet).toHaveBeenCalledTimes(1);
  const status = screen.getByRole('status');
  expect(status.getAttribute('aria-busy')).toBe('true');
  expect(status.querySelector('.lucide-refresh-cw')).not.toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();

  rejectRead(new Error('Network connection unavailable'));
  expect((await screen.findByRole('alert')).textContent).toContain('无法读取账号状态');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '连接账号' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(apiGet).toHaveBeenCalledTimes(2);
});

it('shows a single personal connection action and lets an unconnected user inspect published operations', async () => {
  vi.mocked(apiGet).mockResolvedValue({ identities: [app], selectedId: app.id, account: null });
  await showManagement();
  const connect = await screen.findByRole('button', { name: '去认证' });
  expect(screen.queryByText(app.label)).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getAllByRole('switch')).toHaveLength(10 + mcpGroups.length);
  expect(screen.getByRole('switch', { name: '日历访问权限' }).getAttribute('aria-checked')).toBe(
    'false'
  );
  expect(screen.getByText(/查看日历列表.*查看日程.*修改日程.*删除日程/)).toBeTruthy();
  fireEvent.click(connect);
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe('offline_access');
});
it('requests only missing calendar permissions on the original account when the module switch is opened', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  await showManagement();
  await screen.findByRole('button', { name: '连接另一个账号' });
  const calendar = screen.getByRole('switch', { name: '日历访问权限' });
  expect(calendar.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText(/已授权 1\/4 项/)).toBeTruthy();
  fireEvent.click(calendar);
  await confirmReview();
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 calendar:calendar.event:read calendar:calendar.event:update calendar:calendar.event:delete offline_access'
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calendar.getAttribute('aria-checked')).toBe('false');
  expect(apiGet).toHaveBeenCalledWith(
    expect.stringContaining('/feishu-permissions'),
    expect.objectContaining({ query: { view: 'account', identity: 'user-1' } })
  );
});
it('lets users inspect all published modules before connecting, without opening authorization', async () => {
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  await showManagement();
  await screen.findByRole('button', { name: '去认证' });
  const modules = [
    ['日历', ['查看日历列表', '查看日程', '修改日程', '删除日程']],
    ['文档', ['阅读文档', '查看文档段落']],
    ['文档写入', ['新建文档', '追加文档段落', '替换文档段落']],
    ['知识库', ['查看知识空间', '解析知识库链接', '浏览知识库目录']],
    ['云盘', ['浏览文件夹', '搜索云文档']],
    ['电子表格', ['读取单元格范围', '查看单元格与公式', '查看工作表列表']],
    ['多维表格', ['查看数据表记录', '查看数据表列表', '查看字段']],
    [
      '任务',
      [
        '查看任务详情',
        '查看分配给我的任务',
        '查看相关任务',
        '搜索任务',
        '查看任务清单',
        '查看清单中的任务',
        '查看子任务'
      ]
    ],
    ['妙记', ['读取飞书妙记转写', '搜索飞书妙记', '读取飞书妙记基础信息', '读取飞书妙记产物']],
    ['画板', ['查看画板内容', '提取图表源码']]
  ] as const;
  for (const [module, operations] of modules) {
    const name = module === '文档写入' ? '文档写入权限' : module + '访问权限';
    const trigger = screen.getByRole('button', { name: '查看' + name + '详情' });
    trigger.focus();
    fireEvent.click(trigger);
    const drawer = await screen.findByRole('dialog', { name });
    expect(
      within(drawer)
        .getAllByRole('term')
        .map((term) => term.querySelector('span')?.textContent)
    ).toEqual(operations);
    const descriptions = within(drawer).getAllByRole('definition');
    expect(descriptions).toHaveLength(operations.length);
    for (const [index, description] of descriptions.entries()) {
      expect(description.textContent?.trim()).toBeTruthy();
      expect(description.textContent).not.toBe(operations[index]);
    }
    expect(drawer.textContent).not.toMatch(/feishu-|[a-z]+:[a-z]+|scope|offline_access/i);
    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  }
  expect(window.open).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});
it('requires choosing the account before offering scoped consent when two people are connected', async () => {
  const second = { ...identity, id: 'user-2', label: '李敏' };
  const identities = [identity, second, app];
  const summary = { ...base, identities, selectedId: null, account: null };
  vi.mocked(apiGet).mockResolvedValue(summary);
  await showManagement();
  await screen.findByText('李敏');
  expect(screen.getByRole('switch', { name: '日历访问权限' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('combobox', { name: '选择飞书账号' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '补充授权' })).toBeNull();
  expect(screen.queryByText(app.label)).toBeNull();
  vi.mocked(apiGet).mockResolvedValue({
    ...base,
    identities,
    selectedId: second.id,
    account: { ...base.account, label: second.label },
    userBinding: { ...base.userBinding, connectionId: second.id }
  });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '选择飞书账号' }));
  fireEvent.click(await screen.findByText('李敏', { selector: '.ant-select-item-option-content' }));
  const calendar = screen.getByRole('switch', { name: '日历访问权限' });
  await waitFor(() => expect(calendar.hasAttribute('disabled')).toBe(false));
  fireEvent.click(calendar);
  await confirmReview();
  expect((await screen.findByRole('status')).textContent).toContain(
    'user-2 calendar:calendar.event:read'
  );
});

it.each([
  [
    '日历',
    '查看日历列表',
    'calendar:calendar:read calendar:calendar.event:read calendar:calendar.event:update calendar:calendar.event:delete'
  ],
  ['文档', '阅读文档', 'docx:document:readonly'],
  ['文档写入', '新建文档', 'docx:document:create docx:document:write_only docx:document:readonly'],
  ['知识库', '查看知识空间', 'wiki:space:retrieve wiki:node:read wiki:node:retrieve'],
  ['云盘', '浏览文件夹', 'space:document:retrieve search:docs:read'],
  ['电子表格', '读取单元格', 'sheets:spreadsheet:readonly'],
  ['多维表格', '查看数据表记录', 'base:record:read base:table:read base:field:read'],
  ['任务', '查看任务详情', 'task:task:read task:tasklist:read'],
  [
    '妙记',
    '读取飞书妙记转写',
    'minutes:minutes.transcript:export minutes:minutes.search:read minutes:minutes.basic:read minutes:minutes.artifacts:read'
  ],
  ['画板', '查看画板内容', 'board:whiteboard:node:read']
])(
  'requests only the scope for %s / %s on an account with many existing grants',
  async (module, title, scope) => {
    const existing = Array.from({ length: 60 }, (_, n) => 'historical:' + n);
    vi.mocked(apiGet).mockResolvedValue({
      ...base,
      account: { ...base.account, scopes: existing },
      userBinding: { ...base.userBinding, grantedScopes: existing }
    });
    await showManagement();
    const group = module === '文档写入' ? '文档写入权限' : module + '访问权限';
    await screen.findByRole('button', { name: '连接另一个账号' });
    const toggle = screen.getByRole('switch', { name: group });
    expect(toggle.closest('li')?.textContent).toContain(title);
    expect(screen.queryByRole('switch', { name: /审批访问权限/ })).toBeNull();
    fireEvent.click(toggle);
    if (['日历', '文档', '文档写入'].includes(module)) await confirmReview();
    const request = await screen.findByRole('status');
    expect(request.textContent?.trim().split(/\s+/).sort()).toEqual(
      ('user-1 ' + scope + ' offline_access').split(' ').sort()
    );
    expect(request.getAttribute('data-retain')).toBe('true');
  }
);

it('confirms before disabling one account module in KeeCo and restores an existing grant locally', async () => {
  let disabledModules: string[] = [];
  vi.mocked(apiGet).mockImplementation(async () => ({
    ...base,
    account: {
      ...base.account,
      scopes: ['docx:document', 'task:task:read', 'task:tasklist:read'],
      disabledModules
    }
  }));
  vi.mocked(apiRequest).mockImplementation(async (_path, options) => {
    disabledModules = (options?.body as { enabled: boolean }).enabled ? [] : ['documents'];
  });
  await showManagement();
  await screen.findByRole('button', { name: '连接另一个账号' });
  const toggle = () => screen.getByRole('switch', { name: '文档访问权限' });
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle());
  const notice = await screen.findByRole('dialog', { name: '在 KeeCo 中停用文档访问权限？' });
  expect(within(notice).getByText(/张明.*飞书端/)).toBeTruthy();
  fireEvent.click(within(notice).getByRole('button', { name: /取\s*消/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(apiRequest).not.toHaveBeenCalled();
  fireEvent.click(toggle());
  const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
    name: '仅在 KeeCo 停用'
  });
  vi.mocked(apiRequest).mockRejectedValueOnce(new Error('暂时无法保存'));
  fireEvent.click(confirm);
  await within(await screen.findByRole('dialog')).findByRole('alert');
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  const retry = await within(screen.getByRole('dialog')).findByRole('button', {
    name: '仅在 KeeCo 停用'
  });
  fireEvent.click(retry);
  expect(apiRequest).toHaveBeenCalledTimes(2);
  const path = '/api/v1/standard-plugins/installations/installed/feishu-permissions';
  expect(apiRequest).toHaveBeenLastCalledWith(path, {
    method: 'PATCH',
    body: { connectionId: identity.id, module: 'documents', enabled: false }
  });
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  expect(screen.getByRole('switch', { name: '任务访问权限' }).getAttribute('aria-checked')).toBe(
    'true'
  );
  expect(toggle().closest('li')?.textContent).toContain('已在 KeeCo 停用');
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
  expect(apiRequest).toHaveBeenLastCalledWith(path, {
    method: 'PATCH',
    body: { connectionId: identity.id, module: 'documents', enabled: true }
  });
  expect(window.open).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});
it.each([true, false])(
  'restores a locally disabled module only after its missing grant is confirmed (granted=%s)',
  async (granted) => {
    const disabled = { ...base, account: { ...base.account, disabledModules: ['documents'] } };
    vi.mocked(apiGet).mockResolvedValue(disabled);
    vi.mocked(apiRequest).mockResolvedValue(undefined);
    await showManagement();
    await screen.findByRole('button', { name: '连接另一个账号' });
    const toggle = screen.getByRole('switch', { name: '文档访问权限' });
    fireEvent.click(toggle);
    await confirmReview();
    const confirmed = await screen.findByRole('button', { name: '模拟飞书确认' });
    expect(apiRequest).not.toHaveBeenCalled();
    if (granted)
      vi.mocked(apiGet).mockResolvedValue({
        ...disabled,
        account: { ...disabled.account, scopes: ['docx:document'] }
      });
    fireEvent.click(confirmed);
    await waitFor(() => expect(screen.queryByRole('button', { name: '模拟飞书确认' })).toBeNull());
    if (granted)
      expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
        method: 'PATCH',
        body: { connectionId: identity.id, module: 'documents', enabled: true }
      });
    else expect(apiRequest).not.toHaveBeenCalled();
  }
);
it('updates only the confirmed module after the account grant report is refreshed', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  await showManagement();
  await screen.findByRole('button', { name: '连接另一个账号' });
  const toggle = screen.getByRole('switch', { name: '文档访问权限' });
  fireEvent.click(toggle);
  await confirmReview();
  const confirmed = await screen.findByRole('button', { name: '模拟飞书确认' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  vi.mocked(apiGet).mockResolvedValue({
    ...base,
    account: { ...base.account, scopes: [...base.account.scopes, 'docx:document:readonly'] }
  });
  fireEvent.click(confirmed);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(screen.getByRole('switch', { name: '日历访问权限' }).getAttribute('aria-checked')).toBe(
    'false'
  );
});
it('starts web authorization on the original legacy connection directly from its switch', async () => {
  const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=test';
  vi.mocked(apiGet).mockResolvedValue({
    ...base,
    userBinding: undefined,
    legacyConnectionId: identity.id
  });
  vi.mocked(apiCommand).mockResolvedValue({ authorizeUrl: url });
  await showManagement();
  await screen.findByRole('button', { name: '连接另一个账号' });
  fireEvent.click(screen.getByRole('switch', { name: '任务访问权限' }));
  await waitFor(() =>
    expect(window.open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer')
  );
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/connectors/feishu', {
    action: 'authorize',
    connectionId: identity.id,
    requestedScopes: ['task:task:read']
  });
});
it('opens the browser from the first switch click and leaves the module off after cancellation', async () => {
  const actual = await vi.importActual<typeof dialogs>(
    '@keeco/plugins/connections/client/GenericConnectionDialog'
  );
  connectionDialog.actual = actual.GenericConnectionDialog;
  const replace = vi.fn();
  vi.mocked(window.open).mockReturnValue({
    location: { replace },
    closed: false
  } as unknown as Window);
  const url = 'https://accounts.feishu.cn/oauth/v1/device/verify';
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  vi.mocked(apiCommand).mockResolvedValue({
    attemptId: 'new-consent',
    status: 'pending',
    requestedScopes: ['task:task:read', 'task:tasklist:read', 'offline_access'],
    step: { kind: 'show-code', verificationUri: url, userCode: 'from-feishu', intervalSec: 60 }
  });
  vi.mocked(apiRequest).mockResolvedValue({ canceled: true });
  await showManagement();
  await screen.findByRole('button', { name: '去认证' });
  const toggle = screen.getByRole('switch', { name: '任务访问权限' });
  fireEvent.click(toggle);
  expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
  await waitFor(() => expect(replace).toHaveBeenCalledWith(url));
  expect(window.open).toHaveBeenCalledTimes(1);
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/connections/attempts', {
    providerId: 'feishu',
    authMethod: 'device-code',
    requestedScopes: ['task:task:read', 'task:tasklist:read', 'offline_access'],
    returnTo: { kind: 'plugin-detail' }
  });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
  expect(toggle.getAttribute('aria-checked')).toBe('false');
});
it.each([true, false])(
  'reconnects an expired account using its original binding (legacy=%s)',
  async (legacy) => {
    vi.mocked(apiGet).mockResolvedValue({
      ...base,
      account: { ...base.account, status: 'expired' },
      ...(legacy ? { userBinding: undefined, legacyConnectionId: identity.id } : {})
    });
    await showManagement();
    fireEvent.click(await screen.findByRole('button', { name: '重新连接' }));
    const dialog = legacy
      ? await screen.findByRole('dialog')
      : await screen.findByRole('group', { name: '重新连接 · 张明' });
    expect(dialog.textContent).toContain(identity.id);
    if (!legacy) {
      const request = within(dialog).getByRole('status');
      expect(request.textContent?.trim()).toBe(identity.id + ' offline_access');
      expect(request.getAttribute('data-retain')).toBe('true');
    }
  }
);

it('keeps a failed browser request compact and retries the same operation on the original account', async () => {
  const actual = await vi.importActual<typeof dialogs>(
    '@keeco/plugins/connections/client/GenericConnectionDialog'
  );
  connectionDialog.actual = actual.GenericConnectionDialog;
  vi.mocked(apiGet).mockResolvedValue(base);
  vi.mocked(apiCommand)
    .mockRejectedValueOnce(new Error('飞书暂时无法连接'))
    .mockRejectedValueOnce(new Error('飞书暂时无法连接'));
  await showManagement();
  await screen.findByRole('button', { name: '连接另一个账号' });
  fireEvent.click(screen.getByRole('switch', { name: '电子表格访问权限' }));
  const card = within(await screen.findByRole('region', { name: '飞书账号' }));
  await card.findByText('飞书暂时无法连接');
  expect(card.queryByText('授权范围')).toBeNull();
  expect(card.queryByText('sheets:spreadsheet:readonly')).toBeNull();
  fireEvent.click(card.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(apiCommand).toHaveBeenCalledTimes(2));
  for (const [, payload] of vi.mocked(apiCommand).mock.calls) {
    expect(payload).toMatchObject({
      connectionId: 'user-1',
      requestedScopes: ['sheets:spreadsheet:readonly', 'offline_access'],
      includeGrantedScopes: true
    });
  }
});

it('opens official registration for a first-time user and continues account consent with the registered client', async () => {
  const url = 'https://open.feishu.cn/page/cli?user_code=example';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
    vi.mocked(apiResponse)
      .mockResolvedValueOnce(
        Response.json({ phase: 'waiting', attemptId: 'attempt', url, intervalMs: 40 })
      )
      .mockResolvedValueOnce(Response.json({ phase: 'ready', appId: 'registered' }));
    await showManagement();
    const connect = await screen.findByRole('button', { name: '去认证' });
    expect(apiResponse).not.toHaveBeenCalled();
    fireEvent.click(connect);
    await confirmReview();
    fireEvent.click(await screen.findByRole('button', { name: '模拟缺少应用登记' }));
    expect(
      (await screen.findByRole('link', { name: '打开飞书授权网页' })).getAttribute('href')
    ).toBe(url);
    expect(screen.queryByRole('textbox')).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('status').getAttribute('data-app')).toBe('registered')
    );
    expect(screen.getByRole('status').getAttribute('data-setup')).toBe('false');
    expect(screen.getByRole('status').getAttribute('data-web')).toBe('true');
    expect(screen.getByRole('status').textContent?.trim()).toBe('offline_access');
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    expect(apiResponse).toHaveBeenLastCalledWith(
      expect.stringContaining('/installed/feishu-personal-app'),
      expect.objectContaining({ body: { action: 'poll', attemptId: 'attempt' } })
    );
  } finally {
    open.mockRestore();
  }
});

it('replaces the centered authentication action with the verified account only after confirmation', async () => {
  const focusWindow = mockDesktopFocus();
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  await showManagement();
  const region = within(await screen.findByRole('region', { name: '飞书账号' }));
  const start = await region.findByRole('button', { name: '去认证' });
  expect(region.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(start);
  await confirmReview();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(region.queryByText('已认证 · 飞书授权')).toBeNull();
  expect(focusWindow).not.toHaveBeenCalled();
  vi.mocked(apiGet).mockResolvedValue(base);
  fireEvent.click(await region.findByRole('button', { name: '模拟飞书确认' }));
  await region.findByText('张明');
  await region.findByText('已认证 · 飞书授权');
  await region.findByRole('button', { name: '连接另一个账号' });
  expect(region.queryByRole('button', { name: '去认证' })).toBeNull();
  expect(focusWindow).toHaveBeenCalledOnce();
});

it.each(['open-url', 'show-code'] as const)(
  'keeps the %s browser consent step and its provider response in the account card',
  async (kind) => {
    const focusWindow = mockDesktopFocus();
    const actual = await vi.importActual<typeof dialogs>(
      '@keeco/plugins/connections/client/GenericConnectionDialog'
    );
    connectionDialog.actual = actual.GenericConnectionDialog;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const url = 'https://accounts.feishu.cn/oauth/v1/device/verify';
    const userCode = 'test-code-from-response';
    vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
    vi.mocked(apiCommand).mockResolvedValue({
      attemptId: 'consent-attempt',
      status: 'pending',
      requestedScopes: ['offline_access'],
      step:
        kind === 'show-code'
          ? { kind, verificationUri: url, userCode, intervalSec: 60 }
          : { kind, url }
    });
    vi.mocked(apiRequest).mockResolvedValue({ canceled: true });
    try {
      await showManagement();
      const card = within(await screen.findByRole('region', { name: '飞书账号' }));
      fireEvent.click(await card.findByRole('button', { name: '去认证' }));
      await confirmReview();
      const link = await card.findByRole('link', { name: '打开飞书授权网页' });
      expect(link.getAttribute('href')).toBe(url);
      expect(card.getByRole('status').textContent?.includes(userCode)).toBe(kind === 'show-code');
      expect(card.queryByRole('textbox')).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(card.getByRole('button', { name: '取消' }));
      await card.findByRole('button', { name: '去认证' });
      expect(apiRequest).toHaveBeenCalledWith('/api/v1/connections/attempts/consent-attempt', {
        method: 'DELETE'
      });
      expect(focusWindow).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  }
);

it('cancels an in-flight registration from the card without publishing an account', async () => {
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  let finish!: (response: Response) => void;
  vi.mocked(apiResponse).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  await showManagement();
  const card = within(await screen.findByRole('region', { name: '飞书账号' }));
  fireEvent.click(await card.findByRole('button', { name: '去认证' }));
  await confirmReview();
  fireEvent.click(await card.findByRole('button', { name: '模拟缺少应用登记' }));
  fireEvent.click(await card.findByRole('button', { name: '取消' }));
  finish(Response.json({ phase: 'ready', appId: 'late-app' }));
  expect(await card.findByRole('button', { name: '去认证' })).toBeTruthy();
  expect(card.queryByText('已认证 · 飞书授权')).toBeNull();
  expect(card.queryByRole('status')).toBeNull();
});

it('reviews the identity and document grants separately before opening Feishu', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  show();
  fireEvent.click(await screen.findByRole('button', { name: '授权文档' }));
  const review = within(await screen.findByRole('dialog', { name: '访问飞书云文档' }));
  expect(review.getByText('本次仅申请读取文档')).toBeTruthy();
  expect(review.getByText('张明')).toBeTruthy();
  expect(window.open).not.toHaveBeenCalled();
  fireEvent.click(review.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(apiGet).toHaveBeenCalledTimes(1);
  expect(apiCommand).not.toHaveBeenCalled();
});
it('lets a reader authorize just the event scope without accepting updates or deletion', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  await showManagement();
  await screen.findByText('张明');
  fireEvent.click(screen.getByRole('switch', { name: '日历访问权限' }));
  fireEvent.click(await screen.findByRole('button', { name: '按操作选择权限' }));
  const details = within(await screen.findByRole('dialog', { name: '日历访问权限' }));
  expect(details.getByText('已授权')).toBeTruthy();
  fireEvent.click(details.getByRole('button', { name: '授权「查看日程」' }));
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 calendar:calendar.event:read offline_access'
  );
  expect(apiRequest).not.toHaveBeenCalled();
});
it('can disable partial task access without first granting the remaining actions', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    ...base,
    account: { ...base.account, scopes: ['task:task:read'] }
  });
  await showManagement();
  await screen.findByText('张明');
  fireEvent.click(screen.getByRole('button', { name: '查看任务访问权限详情' }));
  const details = within(await screen.findByRole('dialog', { name: '任务访问权限' }));
  expect(details.getByText(/已授权 5\/7 项/)).toBeTruthy();
  fireEvent.click(details.getByRole('button', { name: '仅在 KeeCo 停用' }));
  const confirmation = within(
    await screen.findByRole('dialog', { name: '在 KeeCo 中停用任务访问权限？' })
  );
  fireEvent.click(confirmation.getByRole('button', { name: '仅在 KeeCo 停用' }));
  await waitFor(() =>
    expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining('/feishu-permissions'), {
      method: 'PATCH',
      body: { connectionId: 'user-1', module: 'tasks', enabled: false }
    })
  );
  expect(window.open).not.toHaveBeenCalled();
});

it('offers calendar sync without requesting write access or reading calendar sources before consent', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  show(true);
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  fireEvent.click(await screen.findByRole('button', { name: '授权读取日历和日程' }));
  expect((await screen.findByRole('status')).textContent?.trim()).toBe(
    'user-1 calendar:calendar.event:read offline_access'
  );
  expect(apiGet).not.toHaveBeenCalledWith(
    expect.stringContaining('/feishu-calendar/'),
    expect.anything()
  );
});
it('binds calendar selection to an active, readable account and hides it while locally disabled', async () => {
  const get = vi.mocked(apiGet);
  get.mockImplementation(async (path) => {
    if (path.endsWith('/feishu-permissions'))
      return {
        ...base,
        account: {
          ...base.account,
          scopes: [...base.account.scopes, 'calendar:calendar.event:read']
        }
      };
    if (path.endsWith('/items/calendar-source')) return { item: { id: 'calendar-source' } };
    if (path.endsWith('/feishu-calendar/installations')) return [];
    throw Error(path);
  });
  show(true);
  expect(await screen.findByRole('button', { name: '管理连接' })).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '管理连接' }));
  expect(await screen.findByText('选择来源')).toBeTruthy();
  cleanup();
  get
    .mockReset()
    .mockResolvedValue({ ...base, account: { ...base.account, disabledModules: ['calendar'] } });
  show(true);
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  expect(await screen.findByText('日历已停用，请先检查日历访问权限。')).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(1);
});

it('checks an outstanding Feishu browser grant and retries only after an explicit request', async () => {
  const actual = await vi.importActual<typeof dialogs>(
    '@keeco/plugins/connections/client/GenericConnectionDialog'
  );
  connectionDialog.actual = actual.GenericConnectionDialog;
  const url = 'https://accounts.feishu.cn/oauth/v1/device/verify';
  const pending = {
    attemptId: 'grant',
    status: 'pending',
    requestedScopes: ['offline_access'],
    step: {
      kind: 'show-code',
      verificationUri: url,
      userCode: 'code-from-response',
      intervalSec: 60
    }
  };
  vi.mocked(apiGet)
    .mockResolvedValueOnce({ identities: [], selectedId: null, account: null })
    .mockResolvedValue({ ...pending, step: null, status: 'expired' });
  vi.mocked(apiCommand)
    .mockResolvedValueOnce(pending)
    .mockResolvedValue({ ...pending, attemptId: 'retry-grant' });
  vi.mocked(apiRequest).mockResolvedValue({ canceled: true });
  show();
  fireEvent.click(await screen.findByRole('button', { name: '连接账号' }));
  await confirmReview();
  const waiting = within(await screen.findByRole('dialog', { name: '正在连接飞书' }));
  expect(
    (await waiting.findByRole('link', { name: '打开飞书授权网页' })).getAttribute('href')
  ).toBe(url);
  expect(waiting.getByRole('status').textContent).toContain('code-from-response');
  fireEvent.click(waiting.getByRole('button', { name: '检查状态' }));
  const expired = within(await screen.findByRole('dialog', { name: '飞书授权未完成' }));
  expect(expired.getByRole('alert').textContent).toContain('授权已过期');
  expect(apiGet).toHaveBeenCalledWith('/api/v1/connections/attempts/grant');
  expect(apiCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(expired.getByRole('button', { name: '重新授权' }));
  const retried = within(await screen.findByRole('dialog', { name: '正在连接飞书' }));
  await retried.findByRole('button', { name: '检查状态' });
  expect(apiCommand).toHaveBeenCalledTimes(2);
  fireEvent.click(retried.getByRole('button', { name: '取消' }));
  await waitFor(() =>
    expect(apiRequest).toHaveBeenCalledWith('/api/v1/connections/attempts/retry-grant', {
      method: 'DELETE'
    })
  );
});

it('reviews a single account in the plugin detail before opening permissions or disconnecting', async () => {
  vi.mocked(apiGet).mockResolvedValue(base);
  show(false, true);
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  const review = within(await screen.findByRole('dialog', { name: '管理连接 · 飞书' }));
  expect(review.getByText('张明')).toBeTruthy();
  fireEvent.click(review.getByRole('button', { name: '断开连接' }));
  const disconnect = within(await screen.findByRole('dialog', { name: '断开「张明」的连接？' }));
  fireEvent.click(disconnect.getByRole('button', { name: '取消' }));
  fireEvent.click(await screen.findByRole('button', { name: '管理权限' }));
  expect(await screen.findByRole('switch', { name: '文档访问权限' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(apiRequest).not.toHaveBeenCalled();
});

it('reviews document access on the current Feishu account, supports cancellation and retries the same local setting', async () => {
  let disabledModules: string[] = [];
  vi.mocked(apiGet).mockImplementation(async () => ({
    ...base,
    account: { ...base.account, scopes: ['docx:document'], disabledModules }
  }));
  vi.mocked(apiRequest)
    .mockRejectedValueOnce(new Error('暂时无法保存'))
    .mockImplementation(async () => {
      disabledModules = ['documents'];
    });
  show(false, true);
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '关闭文档访问' }));
    return within(await screen.findByRole('dialog', { name: '关闭文档访问？' }));
  };
  const first = await open();
  expect(first.getByRole('status').textContent).toContain('张明');
  expect(first.getByText('飞书端的原授权和其他模块保持不变。')).toBeTruthy();
  fireEvent.click(first.getByRole('button', { name: '取消' }));
  expect(apiRequest).not.toHaveBeenCalled();
  const second = await open();
  fireEvent.click(second.getByRole('button', { name: '关闭访问' }));
  expect((await second.findByRole('alert')).textContent).toContain('暂时无法保存');
  fireEvent.click(second.getByRole('button', { name: '关闭访问' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(apiRequest).toHaveBeenCalledTimes(2);
  expect(apiRequest).toHaveBeenLastCalledWith(
    '/api/v1/standard-plugins/installations/installed/feishu-permissions',
    { method: 'PATCH', body: { connectionId: identity.id, module: 'documents', enabled: false } }
  );
  expect(window.open).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});

it.each([true, false])(
  'keeps one pending attempt when using the phone (same device=%s)',
  async (mobile) => {
    const form = await import('@keeco/shared/hooks/useMobileForm');
    vi.spyOn(form, 'useMobileForm').mockReturnValue(mobile);
    const actual = await vi.importActual<typeof dialogs>(
      '@keeco/plugins/connections/client/GenericConnectionDialog'
    );
    connectionDialog.actual = actual.GenericConnectionDialog;
    const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABC-123';
    const pending = {
      attemptId: 'phone-attempt',
      status: 'pending',
      requestedScopes: ['offline_access'],
      step: { kind: 'show-code', verificationUri: url, userCode: 'ABC-123', intervalSec: 60 }
    };
    vi.mocked(apiGet)
      .mockResolvedValueOnce({ identities: [], selectedId: null, account: null })
      .mockResolvedValue({ ...pending, step: null, status: 'expired' });
    vi.mocked(apiCommand).mockResolvedValue(pending);
    show();
    fireEvent.click(await screen.findByRole('button', { name: '连接账号' }));
    const review = within(await screen.findByRole('dialog', { name: '连接飞书' }));
    if (mobile) expect(review.queryByRole('button', { name: '用手机飞书扫码' })).toBeNull();
    fireEvent.click(review.getByRole('button', { name: mobile ? '前往授权' : '用手机飞书扫码' }));
    const dialog = await screen.findByRole('dialog', { name: '正在连接飞书' });
    const waiting = within(dialog);
    expect(
      (await waiting.findByRole('link', { name: '打开飞书授权网页' })).getAttribute('href')
    ).toBe(url);
    expect(window.open).not.toHaveBeenCalled();
    expect(waiting.getByRole('status').textContent).toContain('ABC-123');
    if (mobile) {
      const launch = waiting.getByRole('link', { name: '打开飞书 App' });
      const link = new URL(launch.getAttribute('href')!);
      expect(link.origin + link.pathname).toBe('https://applink.feishu.cn/client/web_url/open');
      expect(Object.fromEntries(link.searchParams)).toEqual({ mode: 'window', url });
      expect(launch.getAttribute('rel')).toContain('noreferrer');
      expect(dialog.querySelector('.keeco-qr')).toBeNull();
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      const pollCalls = vi
        .mocked(apiGet)
        .mock.calls.filter(
          ([path]) => path === '/api/v1/connections/attempts/phone-attempt'
        ).length;
      fireEvent(document, new Event('visibilitychange'));
      expect(
        vi
          .mocked(apiGet)
          .mock.calls.filter(([path]) => path === '/api/v1/connections/attempts/phone-attempt')
          .length
      ).toBe(pollCalls);
      visibility.mockReturnValue('visible');
      fireEvent(document, new Event('visibilitychange'));
    } else {
      expect(waiting.getByText('用手机飞书扫码')).toBeTruthy();
      expect(dialog.querySelector('.keeco-qr svg')).toBeTruthy();
      fireEvent.click(waiting.getByRole('button', { name: '检查状态' }));
    }
    await screen.findByRole('dialog', { name: '飞书授权未完成' });
    expect(apiGet).toHaveBeenCalledWith('/api/v1/connections/attempts/phone-attempt');
    expect(apiCommand).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: '打开飞书 App' })).toBeNull();
    expect(document.querySelector('.keeco-qr')).toBeNull();
  }
);

it('does not launch another tab between mobile app registration and user consent', async () => {
  const form = await import('@keeco/shared/hooks/useMobileForm');
  vi.spyOn(form, 'useMobileForm').mockReturnValue(true);
  const url = 'https://open.feishu.cn/page/cli?user_code=registration';
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  vi.mocked(apiResponse)
    .mockResolvedValueOnce(
      Response.json({ phase: 'waiting', attemptId: 'app', url, intervalMs: 60_000 })
    )
    .mockResolvedValueOnce(Response.json({ phase: 'ready', appId: 'registered' }));
  await showManagement();
  fireEvent.click(await screen.findByRole('button', { name: '去认证' }));
  await confirmReview();
  fireEvent.click(await screen.findByRole('button', { name: '模拟缺少应用登记' }));
  const launch = await screen.findByRole('link', { name: '打开飞书 App' });
  expect(new URL(launch.getAttribute('href')!).searchParams.get('url')).toBe(url);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  fireEvent(document, new Event('visibilitychange'));
  expect(apiResponse).toHaveBeenCalledTimes(2);
  expect(apiResponse).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ body: { action: 'poll', attemptId: 'app' } })
  );
  await waitFor(() =>
    expect(screen.getByRole('status').getAttribute('data-app')).toBe('registered')
  );
  expect(screen.getByRole('status').getAttribute('data-web')).toBe('false');
  expect(window.open).not.toHaveBeenCalled();
});

const approvals = [
  ['approval.tasks.query', 'approval:task:read'],
  ['approval.instances.get', 'approval:instance:read']
].map(([name, scope]) => ({
  ...catalogTool,
  id: 'mcp-catalog-' + name,
  name,
  risk: 'read',
  title: name,
  scopes: [[scope]]
}));
it('requests the missing work reads together and enables only reviewed tools after consent', async () => {
  const enabled = ['mcp-chats', 'mcp-messages', 'mcp-mail', ...approvals.map((tool) => tool.id)];
  const extra = ['mcp-auto', 'mcp-messages-writing', catalogTool.id];
  const existing = ['im:chat:read', 'calendar:calendar:read'];
  const missing = [
    'im:message.group_msg:get_as_user',
    'im:message:readonly',
    'mail:user_mailbox.message:readonly',
    'mail:user_mailbox.message.subject:read',
    'mail:user_mailbox.message.body:read',
    'mail:user_mailbox.message.address:read',
    'approval:task:read',
    'approval:instance:read'
  ];
  const report = (scopes: string[], disabled: string[]) => ({
    ...mcpReport(scopes, disabled),
    mcpCatalog: [...approvals, catalogTool],
    mcpAuto: false
  });
  vi.mocked(apiGet).mockResolvedValue(report(existing, [...enabled, ...extra]));
  show(false, true);
  for (const name of [/群消息/, /飞书邮件/, /我的审批/])
    fireEvent.click(await screen.findByRole('checkbox', { name }));
  expect(screen.queryByRole('link', { name: '在 KeeBot 设置预读' })).toBeNull();
  fireEvent.click(screen.getByText(/待补充 8 项读取权限/));
  expect(screen.getByRole('button', { name: '复制给管理员的权限说明' })).toBeTruthy();
  expect(window.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '前往飞书授权' }));
  const request = await screen.findByRole('status');
  expect(request.getAttribute('data-retain')).toBe('true');
  expect(request.textContent?.trim().split(/\s+/).sort()).toEqual(
    ['user-1', ...missing, 'offline_access'].sort()
  );
  const granted = [...existing, ...missing];
  vi.mocked(apiGet).mockResolvedValue(report(granted, [...enabled, ...extra]));
  fireEvent.click(screen.getByRole('button', { name: '模拟飞书确认' }));
  const enable = await screen.findByRole('button', { name: '启用所选只读工具' });
  await waitFor(() => expect(enable.hasAttribute('disabled')).toBe(false));
  expect(apiRequest).not.toHaveBeenCalled();
  vi.mocked(apiRequest).mockImplementation(async () => {
    vi.mocked(apiGet).mockResolvedValue(report(granted, extra));
  });
  fireEvent.click(enable);
  await screen.findByText(/所选读取权限和工具已就绪/);
  const setup = await screen.findByRole('link', { name: '在 KeeBot 设置预读' });
  expect(setup.getAttribute('href')).toBe(
    '/kee?view=settings&pane=feishu&installationId=installed&connectionId=user-1&sources=chat%2Cmail%2Capproval'
  );
  expect(vi.mocked(apiRequest).mock.calls.map(([, options]) => options?.body)).toEqual(
    enabled.map((module) => ({ connectionId: 'user-1', module, enabled: true }))
  );
});

it.each(['personal', 'purchase'])(
  'selects only an owned personal app and separates %s identity',
  async (mode) => {
    const purchase = mode === 'purchase';
    const providerId = 'feishu';
    const active = {
      appId: 'client',
      clientId: 'cli_selected',
      tenantId: 'tenant',
      providerId,
      clientType: 'confidential',
      appType: 'personal',
      status: 'active'
    };
    vi.mocked(apiGet).mockImplementation(async (path) => {
      if (path.endsWith('/feishu-permissions'))
        return purchase ? mcpReport([]) : { identities: [], selectedId: null };
      if (path.endsWith('/connections/apps'))
        return {
          apps: [
            active,
            { ...active, appId: 'other', clientId: 'cli_unrelated' },
            { ...active, appId: 'company', clientId: 'cli_company', appType: 'enterprise' }
          ]
        };
      if (path.endsWith('/connections/providers'))
        return {
          providers: [
            {
              providerId,
              title: '飞书',
              manifest: { scopes: {} },
              authMethods: [],
              personalAppClientTypes: ['confidential']
            }
          ]
        };
      if (path.endsWith('/connections')) return { connections: [] };
      if (path.endsWith('/apps/client/auth-methods'))
        return {
          appId: 'client',
          providerId,
          connectionId: null,
          methods: [
            {
              id: 'device-code',
              requiredScopes: ['offline_access'],
              available: true,
              reason: null
            },
            {
              id: 'client-credentials',
              requiredScopes: ['tenant:tenant:readonly'],
              available: true,
              reason: null
            }
          ]
        };
      throw Error(path);
    });
    show(false, true);
    fireEvent.click(await screen.findByText('自建应用与采购预审'));
    fireEvent.click(
      await screen.findByRole('button', { name: purchase ? '授权采购预审' : '使用自建应用连接' })
    );
    const radio = await screen.findByRole('radio', { name: /cli_selected/ });
    expect(screen.queryByText('cli_company')).toBeNull();
    if (purchase) expect(screen.queryByText('cli_unrelated')).toBeNull();
    else expect(screen.getByText('登记个人应用')).toBeTruthy();
    fireEvent.click(radio);
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await screen.findByRole('radio', { name: purchase ? '应用身份授权' : '设备码授权' });
    expect(
      screen.queryByRole('radio', { name: purchase ? '设备码授权' : '应用身份授权' })
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '继续授权' }));
    const request = await screen.findByRole('status');
    expect(request.getAttribute('data-app')).toBe('client');
    expect(request.textContent?.trim().split(/\s+/)).toEqual(
      purchase
        ? ['tenant:tenant:readonly', 'approval:approval:readonly', 'sheets:spreadsheet:readonly']
        : ['offline_access']
    );
    expect(apiRequest).not.toHaveBeenCalled();
  }
);

it('keeps the selected work sources when inspecting document access, sync or tools in the plugin', async () => {
  vi.mocked(apiGet).mockResolvedValue(mcpReport(['docx:document']));
  show(true, true, '/market/plugins?setup=work&connectionId=user-1&sources=mail');
  const mail = () => screen.getByRole('checkbox', { name: /飞书邮件/ }) as HTMLInputElement;
  await screen.findByRole('tab', { name: '预读与预审' });
  expect(mail().checked).toBe(true);
  expect(screen.queryByRole('button', { name: '使用自建应用连接' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '文档与资料' }));
  const docs = await screen.findByRole('button', { name: '查看文档访问权限详情' });
  expect(docs.textContent).toContain('已授权');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '查看日历访问权限详情' })).toBeNull();
  fireEvent.click(docs);
  const details = within(await screen.findByRole('dialog', { name: '文档访问权限' }));
  expect(details.getByRole('button', { name: '仅在 KeeCo 停用' })).toBeTruthy();
  fireEvent.click(details.getByRole('button', { name: /关闭|Close/ }));
  fireEvent.click(screen.getByRole('tab', { name: '日历与待办' }));
  expect(await screen.findByRole('button', { name: '授权读取日历和日程' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '工具权限' }));
  expect(await screen.findByRole('region', { name: 'MCP 权限' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '预读与预审' }));
  expect(mail().checked).toBe(true);
  expect(apiCommand).not.toHaveBeenCalled();
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('does not preselect a different account when the linked one disappeared', async () => {
  vi.mocked(apiGet).mockResolvedValue(mcpReport([]));
  show(false, true, '/market/plugins?setup=work&connectionId=gone&sources=mail');
  await screen.findByText('原飞书账号已不可用，请重新选择。');
  expect(screen.getByRole('combobox', { name: '选择飞书账号' })).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: /飞书邮件/ })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});

it('separates an expired account from missing work grants', async () => {
  const report = mcpReport([]);
  vi.mocked(apiGet).mockResolvedValue({
    ...report,
    account: { ...report.account, status: 'expired' }
  });
  show(false, true, '/market/plugins');
  const expired = { ...report, account: { ...report.account, status: 'expired' } };
  vi.mocked(apiCommand).mockResolvedValueOnce(expired);
  fireEvent.click(await screen.findByRole('button', { name: '管理权限' }));
  fireEvent.click(await screen.findByRole('button', { name: '同步权限' }));
  await screen.findByRole('button', { name: '重新授权' });
  expect(apiCommand).toHaveBeenCalledWith(expect.stringMatching(/feishu-permissions\/sync$/), {
    connectionId: identity.id,
    appId: 'client'
  });
  expect(screen.queryByRole('checkbox', { name: /群消息/ })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});

it('presents partial calendar access as a list of operations without launching consent', async () => {
  vi.mocked(apiGet).mockResolvedValue(mcpReport(['calendar:calendar:read']));
  show(true, true, '/market/plugins');
  fireEvent.click(await screen.findByRole('button', { name: '管理连接' }));
  fireEvent.click(await screen.findByRole('button', { name: '功能设置' }));
  fireEvent.click(await screen.findByRole('tab', { name: '日历与待办' }));
  const calendar = await screen.findByRole('button', { name: '查看日历访问权限详情' });
  expect(calendar.textContent).toMatch(/已授权 1\/4 项/);
  fireEvent.click(calendar);
  const drawer = within(await screen.findByRole('dialog', { name: '日历访问权限' }));
  expect(drawer.getByRole('button', { name: '授权全部操作' })).toBeTruthy();
  expect(drawer.getByRole('button', { name: '仅在 KeeCo 停用' })).toBeTruthy();
  expect(apiRequest).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('returns a procurement request to the app grant before showing the personal setup link', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    ...mcpReport(['approval:task:read', 'approval:instance:read'], []),
    mcpCatalog: approvals
  });
  show(
    false,
    true,
    '/market/plugins?setup=work&connectionId=user-1&sources=approval&purchase=1&grant=app'
  );
  await screen.findByRole('button', { name: '授权采购预审' });
  expect(screen.queryByRole('link', { name: '在 KeeBot 设置预读' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('keeps work permission scope and account in the real browser failure review', async () => {
  const actual = await vi.importActual<typeof dialogs>(
    '@keeco/plugins/connections/client/GenericConnectionDialog'
  );
  connectionDialog.actual = actual.GenericConnectionDialog;
  vi.mocked(apiGet).mockResolvedValue(mcpReport(['im:chat:read']));
  vi.mocked(apiCommand).mockRejectedValueOnce(new Error('无法授予'));
  show(false, true, '/market/plugins?setup=work&connectionId=user-1&sources=chat');
  fireEvent.click(await screen.findByRole('button', { name: '前往飞书授权' }));
  const failure = within(await screen.findByRole('dialog', { name: '飞书授权未完成' }));
  expect(failure.getByText('张明')).toBeTruthy();
  expect(failure.getByText(/待补充 2 项读取权限/)).toBeTruthy();
  expect(failure.queryByText(/文档|日历|查看群信息/)).toBeNull();
  fireEvent.click(failure.getByRole('button', { name: '返回' }));
  await screen.findByRole('checkbox', { name: /群消息/, checked: true });
  expect(apiCommand).toHaveBeenCalledTimes(1);
});

it('keeps the first connection on the account card and cancels without requesting authorization', async () => {
  vi.mocked(apiGet).mockResolvedValue({ identities: [], selectedId: null, account: null });
  showCatalog(vi.fn(), 'installed');
  await screen.findByRole('button', { name: '连接账号' });
  expect(screen.queryByRole('checkbox', { name: /群消息/ })).toBeNull();
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByRole('button', { name: '管理权限' })).toBeNull();
  expect(screen.getByText('未授权')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '连接账号' }));
  const review = within(await screen.findByRole('dialog', { name: '连接飞书' }));
  fireEvent.click(review.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '连接账号' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});

it('uses the actual user grant after batch consent and keeps the remaining scopes unavailable', async () => {
  const tools = approvals.map((t) => ({ ...t, service: 'approval' }));
  const result = (scopes: string[]) => ({
    ...mcpReport(
      scopes,
      tools.map((t) => t.id)
    ),
    mcpCatalog: tools
  });
  vi.mocked(apiGet).mockResolvedValue(result([]));
  vi.mocked(apiCommand).mockResolvedValueOnce(result(['approval:instance:read']));
  showCatalog(vi.fn(), 'installed');
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole('button', { name }));
  await click('管理权限');
  await click('按权限');
  await click('审批');
  await click('按组授权 · 审批查询');
  await click('前往飞书授权');
  await click('模拟飞书确认');
  const feedback = within(await screen.findByRole('dialog', { name: '权限同步' }));
  await feedback.findByText('部分权限未获授');
  expect(feedback.getByText('读取审批任务')).toBeTruthy();
  await click('查看权限');
  expect((await screen.findByRole('button', { name: '读取审批实例' })).textContent).toContain(
    '已授权'
  );
  expect(screen.getByRole('button', { name: '读取审批任务' }).textContent).not.toContain('已授权');
  expect(apiRequest).not.toHaveBeenCalled();
});

it('rejects consent if a different application is bound while reviewing a single permission', async () => {
  const original = mcpReport([]);
  const get = vi.mocked(apiGet).mockResolvedValue(original);
  showCatalog(vi.fn(), 'installed');
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole('button', { name }));
  await click('管理权限');
  await click('按权限');
  await click('查看群信息');
  get.mockResolvedValue({
    ...original,
    userBinding: { ...original.userBinding, appId: 'replacement' }
  });
  await click('前往飞书授权');
  await screen.findByText('授权状态已变化');
  expect(screen.queryByText('模拟飞书确认')).toBeNull();
  expect(apiRequest).not.toHaveBeenCalled();
});
