import { ConfigProvider } from '@keeco/components/basic';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { FrameworkSkills } from './FrameworkSkills';
import { PluginMcpSharing } from './PluginMcpSharing';

vi.mock('@keeco/shared/api/client', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function mount(child: React.ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {child}
    </QueryClientProvider>
  );
}
const target = [{ key: 'codex', label: 'Codex', projects: true }];
function deferred() {
  let settle!: () => void;
  return {
    promise: new Promise<void>((resolve) => {
      settle = resolve;
    }),
    settle: () => settle()
  };
}
function installDialog() {
  return screen.findByRole('dialog', { name: '安装到 KeeCo' });
}
it('scans the selected project and imports the selected skill once', async () => {
  vi.mocked(apiGet).mockResolvedValue(target);
  let installed = false;
  const gate = deferred();
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/previous-links')) return [];
    if (path.endsWith('/project')) return { id: 'project-id', path: '/example/project' };
    if (path.endsWith('/scan'))
      return [
        {
          key: 'one',
          name: 'example-skill',
          description: 'Read notes',
          scope: 'repo',
          path: '/example/project/skill/SKILL.md',
          enabled: true,
          state: installed ? 'installed' : 'available'
        }
      ];
    if (path.endsWith('/import')) {
      await gate.promise;
      installed = true;
      return {};
    }
    throw new Error('unexpected request');
  });
  mount(<FrameworkSkills owner="local-owner:test" />);
  fireEvent.click(await screen.findByRole('button', { name: '选择项目目录' }));
  await screen.findByText('/example/project');
  fireEvent.click(screen.getByRole('button', { name: '扫描 Codex' }));
  await screen.findByText('Read notes');
  fireEvent.click(screen.getByRole('button', { name: '安装到 KeeCo' }));
  const dialog = await installDialog();
  expect(within(dialog).getByRole('status').textContent).toBe('正在安装');
  expect((within(dialog).getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  gate.settle();
  expect((await within(dialog).findByRole('status')).textContent).toBe('已安装');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('已安装')).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/standard-plugins/frameworks/import', {
    key: 'one',
    framework: 'codex',
    projectId: 'project-id'
  });
});
it('installs every skill chosen with the checkboxes', async () => {
  vi.mocked(apiGet).mockResolvedValue(target);
  const installed = new Set<string>();
  const gates: ReturnType<typeof deferred>[] = [];
  vi.mocked(apiCommand).mockImplementation(async (path, body) => {
    if (path.endsWith('/previous-links')) return [];
    if (path.endsWith('/scan'))
      return ['one', 'two'].map((key) => ({
        key,
        name: key,
        description: key,
        scope: 'user',
        path: '/' + key,
        enabled: true,
        state: installed.has(key) ? 'installed' : 'available'
      }));
    if (path.endsWith('/import')) {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      installed.add((body as { key: string }).key);
      return {};
    }
    throw new Error('unexpected request');
  });
  mount(<FrameworkSkills owner="local-owner:test" />);
  fireEvent.click(await screen.findByRole('button', { name: '扫描 Codex' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '全选' }));
  fireEvent.click(screen.getByRole('button', { name: '安装所选' }));
  const dialog = await installDialog();
  expect(within(dialog).getByText('正在安装 1 / 2')).toBeTruthy();
  expect(within(dialog).getByText('等待安装')).toBeTruthy();
  gates[0]?.settle();
  expect(await within(dialog).findByText('正在安装 2 / 2')).toBeTruthy();
  gates[1]?.settle();
  expect(await within(dialog).findByText('已安装 2 个')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findAllByText('已安装')).toHaveLength(2);
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/standard-plugins/frameworks/import', {
    key: 'one',
    framework: 'codex'
  });
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/standard-plugins/frameworks/import', {
    key: 'two',
    framework: 'codex'
  });
});
it('reports a failed skill and continues with the rest', async () => {
  vi.mocked(apiGet).mockResolvedValue(target);
  const installed = new Set<string>();
  const gates: ReturnType<typeof deferred>[] = [];
  vi.mocked(apiCommand).mockImplementation(async (path, body) => {
    if (path.endsWith('/previous-links')) return [];
    if (path.endsWith('/scan'))
      return ['one', 'two'].map((key) => ({
        key,
        name: key,
        description: key,
        scope: 'user',
        path: '/' + key,
        enabled: true,
        state: installed.has(key) ? 'installed' : 'available'
      }));
    if (path.endsWith('/import')) {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      const key = (body as { key: string }).key;
      if (key === 'one') throw new Error('技能清单已更改，请重新扫描。');
      installed.add(key);
      return {};
    }
    throw new Error('unexpected request');
  });
  mount(<FrameworkSkills owner="local-owner:test" />);
  fireEvent.click(await screen.findByRole('button', { name: '扫描 Codex' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '全选' }));
  fireEvent.click(screen.getByRole('button', { name: '安装所选' }));
  const dialog = await installDialog();
  gates[0]?.settle();
  expect((await within(dialog).findByRole('alert')).textContent).toBe(
    '技能清单已更改，请重新扫描。'
  );
  expect(within(dialog).getByText('正在安装 2 / 2')).toBeTruthy();
  gates[1]?.settle();
  expect(await within(dialog).findByText('1 个已安装，1 个失败')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByRole('button', { name: '安装到 KeeCo' })).toBeTruthy();
  expect(screen.getByText('已安装')).toBeTruthy();
});
it('shows the observed source and offers removal after link verification', async () => {
  const detail = {
    packageId: 'example-package',
    components: [{ id: 'skill:example', kind: 'agent-skill', name: 'example' }]
  };
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.endsWith('/frameworks')
      ? target
      : {
          origin: {
            framework: 'codex',
            scope: 'user',
            path: '/source/SKILL.md',
            plugin: 'example-plugin'
          }
        }
  );
  let state = 'available';
  vi.mocked(apiCommand).mockImplementation(async (_path, body) => {
    const { action } = body as { action: string };
    if (action === 'install') state = 'installed';
    if (action === 'remove') state = 'available';
    return { state };
  });
  mount(<FrameworkSkills owner="local-owner:test" detail={detail} />);
  await screen.findByText('/source/SKILL.md');
  fireEvent.click(await screen.findByRole('button', { name: '链接到 Codex' }));
  fireEvent.click(await screen.findByRole('button', { name: '移除链接' }));
  fireEvent.click(await screen.findByRole('button', { name: '移除' }));
  expect(await screen.findByRole('button', { name: '链接到 Codex' })).toBeTruthy();
});
it('requires tool selection, shows the token once and removes the revoked client', async () => {
  let active = false;
  const url = 'http://127.0.0.1:8000/mcp/plugins/grant';
  vi.mocked(apiGet).mockImplementation(async () => ({
    tools: [{ name: 'todos_read', title: '读取待办' }],
    clients: active
      ? [{ id: 'grant', client: 'Codex', active: true, tools: ['todos_read'], url }]
      : [],
    listenerError: ''
  }));
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/revoke')) {
      active = false;
      return { revoked: true };
    }
    active = true;
    return { id: 'grant', url, token: 'test-only' };
  });
  mount(<PluginMcpSharing installationId="install" packageKey="@keeco/plugins/todos" />);
  const create = await screen.findByRole('button', { name: '仅授权' });
  expect((create as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: '读取待办' }));
  fireEvent.click(create);
  expect(await screen.findByText('Codex 已获授权')).toBeTruthy();
  expect(screen.queryByText(/test-only/)).toBeNull();
  expect(screen.getByRole('button', { name: '复制地址' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看连接令牌' }));
  expect(screen.getByText('test-only')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看连接令牌' }));
  const commands = screen.getByText('Codex 配置命令').closest('details')!;
  commands.open = true;
  fireEvent(commands, new Event('toggle'));
  expect(await screen.findByText(/export KEECO_MCP_grant=test-only/)).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugin-mcp/installations/install', {
    client: 'Codex',
    key: '@keeco/plugins/todos',
    tools: ['todos_read']
  });
  fireEvent.click(screen.getByRole('button', { name: '隐藏令牌' }));
  expect(screen.queryByText(/test-only/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }));
  const confirmation = await screen.findByRole('dialog');
  expect(active).toBe(true);
  fireEvent.click(within(confirmation).getByRole('button', { name: '断开连接' }));
  await waitFor(() => expect(active).toBe(false));
});

it('shows the service and client before revocation and leaves the grant intact on cancel', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    tools: [{ name: 'read', title: '读取待办' }],
    clients: [{ id: 'grant', client: 'Codex', active: true, tools: ['read'] }],
    listenerError: ''
  });
  mount(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <PluginMcpSharing installationId="install" packageKey="todos" serviceName="团队待办" drawer />
    </ConfigProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '撤销授权' }));
  const dialog = await screen.findByRole('dialog', { name: '撤销 Codex 的授权？' });
  expect(within(dialog).getByText('团队待办')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
  const retry = await screen.findByRole('dialog', { name: '撤销 Codex 的授权？' });
  fireEvent.click(within(retry).getByRole('button', { name: '撤销授权' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugin-mcp/clients/grant/revoke', {})
  );
});

it('selects a named client and retries a failed installation without issuing a second grant', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    tools: [{ name: 'read', title: '读取待办' }],
    clients: [],
    listenerError: ''
  });
  let attempts = 0;
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/install')) {
      if (++attempts === 1) throw Error('客户端配置刚被修改，请重试。');
      return { installed: true };
    }
    return {
      id: 'grant-id',
      url: 'http://127.0.0.1:8123/mcp/plugins/grant-id',
      token: 'test-only'
    };
  });
  mount(<PluginMcpSharing installationId="service" packageKey="todos" drawer />);
  await screen.findByRole('radio', { name: 'Cursor' });
  expect(screen.getAllByRole('radio')).toHaveLength(8);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Cursor' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /读取待办/ }));
  fireEvent.click(screen.getByRole('button', { name: '授权并添加到 Cursor' }));
  expect((await screen.findByRole('alert')).textContent).toContain('客户端配置刚被修改');
  expect(screen.queryByText('Codex 配置命令')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '添加到 Cursor' }));
  const confirmation = await screen.findByRole('dialog', { name: '添加到 Cursor？' });
  expect(attempts).toBe(1);
  fireEvent.click(within(confirmation).getByRole('button', { name: '确认添加' }));
  expect(await screen.findByText('已添加到 Cursor')).toBeTruthy();
  expect(
    vi.mocked(apiCommand).mock.calls.filter(([path]) => path.endsWith('/installations/service'))
  ).toHaveLength(1);
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugin-mcp/installations/service', {
    key: 'todos',
    client: 'Cursor',
    tools: ['read']
  });
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugin-mcp/clients/grant-id/install', {
    consent: true
  });
});

it('issues only the memory tools corresponding to the explicitly selected scope rights', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    tools: [
      { name: 'memory.read', title: '读取' },
      { name: 'memory.write', title: '写入' }
    ],
    scopes: [{ kind: 'project', id: 'project-id', label: '项目资料', writable: false }],
    clients: [],
    listenerError: ''
  });
  vi.mocked(apiCommand).mockResolvedValue({
    id: 'grant',
    url: 'http://localhost/mcp/grant',
    token: 'test-only'
  });
  mount(<PluginMcpSharing installationId="install" packageKey="keeco.memory" drawer />);
  const read = await screen.findByRole('checkbox', { name: '项目资料 读取' });
  expect(
    (screen.getByRole('checkbox', { name: '项目资料 写入' }) as HTMLInputElement).disabled
  ).toBe(true);
  fireEvent.click(read);
  expect(screen.getByText('已选 1 个记忆范围 · 读取')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '仅授权' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugin-mcp/installations/install', {
      client: 'Codex',
      key: 'keeco.memory',
      tools: ['memory.read'],
      scopes: [{ kind: 'project', id: 'project-id', read: true, write: false }]
    })
  );
});

it('does not offer an unscoped grant when a scope provider is removed', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    tools: [{ name: 'read', title: '读取' }],
    scopes: [{ kind: 'project', id: 'limited', label: '项目资料', writable: false }],
    clients: [],
    listenerError: ''
  });
  mount(<PluginMcpSharing installationId="install" packageKey="missing" drawer />);
  expect((await screen.findByRole('alert')).textContent).toContain('当前入口不可用。');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: '仅授权' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});
