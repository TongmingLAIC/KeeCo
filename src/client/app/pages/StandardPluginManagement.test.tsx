import { App, ConfigProvider } from '@keeco/components/basic';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiCommand, apiGet } from '../../shared/api/client';
import { ApiError } from '../../shared/api/errors';
import { catalogConnectionPresentation } from '../plugins/catalog/managementContributions';
import { StandardPluginManagement, useManagedInstallation } from './StandardPluginManagement';
import { useStandardPluginPackages } from './standardPluginPackages';
import { usePluginCatalog } from './usePluginCatalog';

vi.mock('../../shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'account', tenantId: 'tenant' } })
}));
vi.mock('../../shared/api/client', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
const snapshot = {
  installation: {
    id: 'installation',
    packageId: 'package',
    controlVersion: 3,
    observedState: 'installed_disabled'
  },
  revision: {
    packageId: 'package',
    packageKey: 'calendar',
    digest: 'digest',
    originalVersion: '1.0',
    components: [
      {
        id: 'mcp:calendar',
        name: 'Calendar',
        kind: 'mcp-server',
        descriptor: { config: { type: 'streamable-http', url: 'https://calendar.example/mcp' } }
      }
    ]
  },
  control: { phase: 'idle' }
};
let approved = false;
let approvalFailure = false;
const addressPath = '/api/v1/mcp/endpoint-addresses';
const approvalPath = '/api/v1/mcp/approvals';
const jsonLabel = 'MCP 配置（JSON）';
const url = 'https://calendar.example/mcp';
const resolved = { data: { addresses: ['203.0.113.1'], privateNetwork: false } };
function paste(text: string, input: HTMLElement = screen.getByLabelText(jsonLabel)) {
  fireEvent.change(input, { target: { value: text } });
}
function withHeaders(headers: Record<string, string>) {
  return JSON.stringify({ mcpServers: { Calendar: { type: 'streamableHttp', url, headers } } });
}
function save() {
  fireEvent.click(screen.getByRole('button', { name: '保存连接配置' }));
}
function show(memoryConnection = false, standalone = false) {
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ConfigProvider theme={{ token: { motion: false } }}>
          <App>
            <StandardPluginManagement
              packageKey={memoryConnection ? 'linkeemem' : 'calendar'}
              connectionOnly={standalone}
              {...(standalone && { registrySettings: {} })}
              connectionPresentation={
                memoryConnection
                  ? catalogConnectionPresentation('linkeemem', 'mcp:linkeemem')
                  : undefined
              }
            />
          </App>
        </ConfigProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}
beforeEach(() => {
  approved = false;
  approvalFailure = false;
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.includes('approvals')) {
      if (approvalFailure) throw new Error('denied');
      return {
        data: approved
          ? [
              {
                installationId: 'installation',
                componentId: 'mcp:calendar',
                packageDigest: 'digest',
                revision: 1,
                status: 'approved',
                addresses: ['203.0.113.1'],
                tools: ['read'],
                profile: '2025-06-18',
                credentialMethod: 'bearer'
              }
            ]
          : []
      } as never;
    }
    return [snapshot] as never;
  });
  vi.mocked(apiCommand).mockReset();
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path === addressPath) return resolved as never;
    if (path === approvalPath) approved = true;
    return {} as never;
  });
});
afterEach(cleanup);

it.each([true, false])(
  'shares in-flight package reads and keeps MCP inventory separate (combined: %s)',
  async (combined) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .mocked(apiGet)
      .mockClear()
      .mockImplementation(async (path) => {
        if (path.endsWith('/packages')) {
          await pending;
          return {
            packages: [snapshot.revision],
            ...(combined && { installations: [snapshot] })
          } as never;
        }
        return [snapshot] as never;
      });
    const directory = renderHook(() => useStandardPluginPackages(true), { wrapper });
    expect(directory.result.current.isLoading).toBe(true);
    directory.unmount();
    const catalog = renderHook(() => usePluginCatalog(null, false), { wrapper });
    release();
    await waitFor(() => expect(catalog.result.current.isSuccess).toBe(true));
    const detail = renderHook(() => useManagedInstallation('calendar', 'installation', 'digest'), {
      wrapper
    });
    expect(detail.result.current.data?.installations).toEqual([snapshot]);
    const mcp = renderHook(() => usePluginCatalog('mcp', false), { wrapper });
    await waitFor(() => expect(mcp.result.current.isSuccess).toBe(true));
    expect(read).toHaveBeenCalledTimes(combined ? 2 : 3);
    expect(read).toHaveBeenCalledWith('/api/v1/standard-plugins/packages', {
      query: { include: 'installations' }
    });
    expect(read).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/installations',
      expect.objectContaining({ query: { inventory: 'mcp' } })
    );
  }
);

it('switches a disabled native connection to the selected builtin without enabling it', async () => {
  const packageKey = '@keeco/plugins/github';
  vi.mocked(apiGet).mockResolvedValue([
    {
      ...snapshot,
      revision: { ...snapshot.revision, packageKey, components: [{ kind: 'bundle-host' }] }
    }
  ] as never);
  const digest = 'sha256:' + '1'.repeat(64);
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <StandardPluginManagement
          packageKey={packageKey}
          builtinTarget={{ key: 'github', digest }}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '切换到此版本' }));
  await waitFor(() => expect(apiCommand).toHaveBeenCalledTimes(1));
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/standard-plugins/builtins/github/install', {
    upgrade: { installationId: 'installation', expectedControlVersion: 3, targetDigest: digest }
  });
});

it('clears historical activation errors from the disabled view after resources have been released', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('approvals')
      ? ({ data: [] } as never)
      : ([
          {
            ...snapshot,
            control: {
              phase: 'idle',
              acquisitions: [
                { componentId: 'mcp:calendar', released: true, failure: 'host_unavailable' }
              ]
            }
          }
        ] as never)
  );
  show();
  await screen.findByRole('switch', { name: '启用插件' });
  expect(screen.queryByText(/当前宿主无法运行此插件/)).toBeNull();
});

it.each([
  ['http://127.0.0.1:8765/mcp', '127.0.0.1'],
  ['http://[::1]:8765/mcp', '::1']
])(
  'requires consent for a private endpoint %s without displaying the DNS result',
  async (url, address) => {
    const current = structuredClone(snapshot);
    current.revision.components[0]!.descriptor.config.url = url;
    vi.mocked(apiGet).mockImplementation(async (path) =>
      path.includes('approvals') ? ({ data: [] } as never) : ([current] as never)
    );
    vi.mocked(apiCommand).mockImplementation(
      async (path) =>
        (path === addressPath
          ? { data: { addresses: [address], privateNetwork: true } }
          : {}) as never
    );
    show();
    const input = await screen.findByLabelText(jsonLabel);
    paste(
      JSON.stringify({
        mcpServers: { Calendar: { url, headers: { Authorization: 'Bearer isolated-test-token' } } }
      }),
      input
    );
    save();
    const consent = await screen.findByRole('checkbox', { name: '允许访问私有网络' });
    expect(apiCommand).toHaveBeenCalledExactlyOnceWith(addressPath, { url });
    expect(screen.queryByLabelText(/允许的 IP 地址/)).toBeNull();
    fireEvent.click(consent);
    save();
    await waitFor(() =>
      expect(apiCommand).toHaveBeenCalledWith(
        '/api/v1/mcp/approvals',
        expect.objectContaining({
          addresses: [address],
          headers: { Authorization: 'Bearer isolated-test-token' },
          allowPrivateNetwork: true
        })
      )
    );
  }
);

it('shows the installed MCP JSON and resolves the address automatically on save', async () => {
  show();
  const input = await screen.findByLabelText<HTMLTextAreaElement>(jsonLabel);
  expect(JSON.parse(input.value)).toEqual({
    mcpServers: { Calendar: { type: 'streamableHttp', url } }
  });
  expect(screen.queryByRole('button', { name: '解析地址' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  save();
  await waitFor(() =>
    expect(apiCommand).toHaveBeenNthCalledWith(
      2,
      approvalPath,
      expect.objectContaining({
        profile: 'auto',
        addresses: resolved.data.addresses,
        allowPrivateNetwork: false
      })
    )
  );
  expect(apiCommand).toHaveBeenNthCalledWith(1, addressPath, { url });
});

it('shows actual handshake facts for an old pinned connection without any version controls', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('approvals')
      ? ({
          data: [
            {
              installationId: 'installation',
              componentId: 'mcp:calendar',
              packageDigest: 'digest',
              revision: 1,
              status: 'approved',
              addresses: ['203.0.113.1'],
              tools: [],
              profile: '2025-06-18',
              connectionInfo: {
                protocolVersion: '2025-06-18',
                server: { name: 'Calendar peer', version: '7.2.0' },
                connectedAt: '2026-11-19T07:00:00.000Z'
              }
            }
          ]
        } as never)
      : ([snapshot] as never)
  );
  show();
  await screen.findByText('Calendar peer');
  expect(screen.getByText('7.2.0')).toBeTruthy();
  // The SDK-negotiated protocol version is part of the handshake facts; an old
  // pinned approval has no version controls, but the fact itself must be shown.
  expect(screen.getByText('2025-06-18')).toBeTruthy();
  expect(screen.queryByLabelText('Calendar MCP 协议版本')).toBeNull();
  expect(screen.queryByText('高级兼容设置')).toBeNull();
  expect(screen.queryByRole('button', { name: '恢复自动协商' })).toBeNull();
  expect(screen.queryByText('实际协议版本')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '保存连接配置' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      '/api/v1/mcp/approvals',
      expect.objectContaining({ profile: 'auto', preserveCredentials: true })
    )
  );
});

it('saves automatic negotiation when an old approval has no profile field', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('approvals')
      ? ({
          data: [
            {
              installationId: 'installation',
              componentId: 'mcp:calendar',
              packageDigest: 'digest',
              revision: 1,
              status: 'approved',
              addresses: ['203.0.113.1'],
              tools: []
            }
          ]
        } as never)
      : ([snapshot] as never)
  );
  show();
  await screen.findByText('已配置连接');
  expect(screen.queryByLabelText('Calendar MCP 协议版本')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '保存连接配置' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      '/api/v1/mcp/approvals',
      expect.objectContaining({ profile: 'auto', preserveCredentials: true })
    )
  );
});

it('enables a code plugin with one switch bound to the displayed revision', async () => {
  const current = {
    ...structuredClone(snapshot),
    codeApproved: false,
    revision: {
      ...snapshot.revision,
      components: [{ id: 'host', name: 'Calendar', kind: 'bundle-host', descriptor: {} }]
    }
  };
  vi.mocked(apiGet).mockResolvedValue([current] as never);
  vi.mocked(apiCommand).mockResolvedValue({} as never);
  show();
  fireEvent.click(await screen.findByRole('switch', { name: '启用插件' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/standard-plugins/installations/${current.installation.id}/enable`,
      {
        expectedControlVersion: current.installation.controlVersion,
        approvedDigest: current.revision.digest
      }
    )
  );
});
it('saves a bearer credential, reloads its non-secret method, and preserves it on later edits', async () => {
  show();
  paste(
    withHeaders({ Authorization: 'Bearer isolated-secret' }),
    await screen.findByLabelText(jsonLabel)
  );
  save();
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      '/api/v1/mcp/approvals',
      expect.objectContaining({
        headers: { Authorization: 'Bearer isolated-secret' },
        profile: 'auto',
        expectedRevision: null
      })
    )
  );
  await screen.findByText('已配置连接');
  cleanup();
  show();
  await screen.findByText('已配置连接');
  expect(screen.getByLabelText<HTMLTextAreaElement>(jsonLabel).value).not.toContain(
    'isolated-secret'
  );
  expect(screen.queryByLabelText('Calendar 允许的工具名')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '保存连接配置' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenLastCalledWith(
      '/api/v1/mcp/approvals',
      expect.objectContaining({
        headers: {},
        preserveCredentials: true,
        expectedRevision: 1,
        profile: 'auto'
      })
    )
  );
});

it('shows one loading status for several MCP components awaiting the same approvals', async () => {
  const [first] = snapshot.revision.components;
  const components = [first, { ...first, id: 'mcp:second' }];
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path === approvalPath
      ? new Promise<never>(() => {})
      : ([{ ...snapshot, revision: { ...snapshot.revision, components } }] as never)
  );
  show();
  await screen.findByRole('status', { name: '正在读取连接配置…' });
  expect(screen.getByRole('switch', { name: '启用插件' })).toBeTruthy();
});

it('keeps installation controls accessible when approval reads fail', async () => {
  approvalFailure = true;
  show();
  await screen.findByText('无法读取连接配置');
  expect((screen.getByRole('switch', { name: '启用插件' }) as HTMLButtonElement).disabled).toBe(
    false
  );
  expect(screen.queryByText('连接尚未授权或已撤销')).toBeNull();
});

it('retains a failed authorization draft for retry', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path === addressPath) return resolved as never;
    throw new Error('offline');
  });
  show();
  const draft = withHeaders({ 'X-API-Key': 'retry-secret' });
  paste(draft, await screen.findByLabelText(jsonLabel));
  save();
  await screen.findByRole('alert');
  expect(screen.getByDisplayValue(draft)).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledWith(
    '/api/v1/mcp/approvals',
    expect.objectContaining({ headers: { 'X-API-Key': 'retry-secret' } })
  );
});

it('accepts a multi-server document for the installed endpoint and refuses an endpoint change', async () => {
  show();
  const input = await screen.findByLabelText(jsonLabel);
  const other = {
    url: 'https://other.example/mcp',
    headers: { Authorization: 'Bearer unrelated' }
  };
  paste(JSON.stringify({ mcpServers: { Calendar: other } }), input);
  save();
  await screen.findByRole('alert');
  expect(apiCommand).not.toHaveBeenCalled();
  paste(
    JSON.stringify({
      mcpServers: {
        Calendar: other,
        intended: { url, headers: { Authorization: 'Bearer intended' } }
      }
    }),
    input
  );
  save();
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      approvalPath,
      expect.objectContaining({
        url,
        headers: { Authorization: 'Bearer intended' }
      })
    )
  );
});

it('reloads a failed transition before recovering and retains the failure across remounts', async () => {
  let current = structuredClone(snapshot) as typeof snapshot & {
    installation: { lastError?: string | null };
  };
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('approvals') ? ({ data: [] } as never) : ([current] as never)
  );
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/enable')) {
      current = {
        ...current,
        installation: {
          ...current.installation,
          controlVersion: 4,
          observedState: 'failed',
          lastError: 'connection_failed'
        },
        control: { phase: 'activation_failed' }
      };
      throw new ApiError(502, 'not safe to render', {
        error: { code: 'activation_failed', reason: 'connection_failed' }
      });
    }
    current = {
      ...current,
      installation: {
        ...current.installation,
        controlVersion: 5,
        observedState: 'installed_disabled',
        lastError: null
      },
      control: { phase: 'idle' }
    };
    return {} as never;
  });
  show();
  fireEvent.click(await screen.findByRole('switch', { name: '启用插件' }));
  await screen.findByText(
    '无法连接插件服务或启动插件程序。请检查服务和程序配置，恢复安装后再启用。'
  );
  await screen.findByRole('button', { name: '恢复安装' });
  expect(screen.queryByText('not safe to render')).toBeNull();
  cleanup();
  show();
  await screen.findByText(
    '无法连接插件服务或启动插件程序。请检查服务和程序配置，恢复安装后再启用。'
  );
  fireEvent.click(screen.getByRole('button', { name: '恢复安装' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenLastCalledWith(
      '/api/v1/standard-plugins/installations/installation/recover',
      { expectedControlVersion: 4 }
    )
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复安装' })).toBeNull());
  expect(screen.getByRole('switch', { name: '启用插件' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows a standalone MCP authentication refusal and retries with the recovered control version', async () => {
  approved = true;
  let current = {
    ...snapshot,
    installation: {
      ...snapshot.installation,
      observedState: 'failed',
      lastError: 'component_failed'
    },
    control: {
      phase: 'idle',
      acquisitions: [{ componentId: 'mcp:calendar', failure: 'mcp_authentication_failed' }]
    }
  };
  const previous = vi.mocked(apiGet).getMockImplementation()!;
  vi.mocked(apiGet).mockImplementation((path, options) =>
    path.endsWith('/installations') ? Promise.resolve([current] as never) : previous(path, options)
  );
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    current = {
      ...current,
      installation: {
        ...current.installation,
        observedState: path.endsWith('/recover') ? 'installed_disabled' : 'active',
        controlVersion: current.installation.controlVersion + 1,
        lastError: ''
      },
      control: { phase: 'idle', acquisitions: [] }
    };
    return current.installation as never;
  });
  show(false, true);
  expect(await screen.findByText('MCP 服务未接受凭据。请在 JSON 中更新凭据后重试。')).toBeTruthy();
  expect(screen.queryByText(/启动插件程序/)).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '重试连接' }));
  await waitFor(() =>
    expect(screen.getByRole('switch', { name: '连接', checked: true })).toBeTruthy()
  );
  expect(apiCommand).toHaveBeenNthCalledWith(
    1,
    '/api/v1/standard-plugins/installations/installation/recover',
    { expectedControlVersion: 3 }
  );
  expect(apiCommand).toHaveBeenNthCalledWith(
    2,
    '/api/v1/standard-plugins/installations/installation/enable',
    { expectedControlVersion: 4 }
  );
});

it('keeps the authorization draft when the post-command state read fails and requires refresh', async () => {
  let readFailure = false;
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.includes('approvals')) return { data: [] } as never;
    if (readFailure) throw new Error('offline');
    return [snapshot] as never;
  });
  vi.mocked(apiCommand).mockImplementation(async () => {
    readFailure = true;
    throw new ApiError(0, 'offline');
  });
  show();
  paste('kept_draft', await screen.findByLabelText(jsonLabel));
  fireEvent.click(screen.getByRole('switch', { name: '启用插件' }));
  await screen.findByText('无法确认最新安装状态。已有内容已保留，请刷新后继续。');
  expect(screen.getByDisplayValue('kept_draft')).toBeTruthy();
  expect((screen.getByRole('switch', { name: '启用插件' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  readFailure = false;
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() =>
    expect((screen.getByRole('switch', { name: '启用插件' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  expect(screen.getByDisplayValue('kept_draft')).toBeTruthy();
});

it('takes a partially active memory plugin through disable, explicit authorization and enable', async () => {
  const memory = {
    ...structuredClone(snapshot),
    revision: {
      ...snapshot.revision,
      packageKey: 'linkeemem',
      components: [{ ...snapshot.revision.components[0]!, name: 'LinkeeMem', id: 'mcp:linkeemem' }]
    },
    control: {
      phase: 'idle',
      acquisitions: [{ componentId: 'mcp:linkeemem', failure: 'connection_approval_required' }]
    }
  };
  memory.installation.observedState = 'partially_active';
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.includes('approvals'))
      return {
        data: approved
          ? [
              {
                installationId: 'installation',
                componentId: 'mcp:linkeemem',
                packageDigest: 'digest',
                status: 'approved',
                tools: [],
                addresses: ['203.0.113.1'],
                revision: 1
              }
            ]
          : []
      } as never;
    return [memory] as never;
  });
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path === addressPath) return resolved as never;
    if (path.endsWith('/disable') || path.endsWith('/enable')) {
      memory.installation.observedState = path.endsWith('/disable')
        ? 'installed_disabled'
        : 'active';
      memory.control.acquisitions = [];
      memory.installation.controlVersion++;
    } else if (path.endsWith('/approvals')) approved = true;
    return {} as never;
  });
  show(true);
  await screen.findByRole('heading', { name: '此版本尚未授权' });
  const config = screen.getByLabelText<HTMLTextAreaElement>(jsonLabel);
  expect(config.value).toContain(url);
  expect(config.readOnly).toBe(true);
  expect(screen.queryByText('移除安装')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '停用并配置授权' }));
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLTextAreaElement>(jsonLabel).readOnly).toBe(false)
  );
  expect(apiCommand).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/standard-plugins/installations/installation/disable',
    { expectedControlVersion: 3 }
  );
  paste(withHeaders({ Authorization: 'Bearer test-credential' }));
  save();
  await screen.findByRole('heading', { name: '授权已保存' });
  expect(apiCommand).toHaveBeenCalledTimes(3);
  expect(apiCommand).toHaveBeenLastCalledWith(
    '/api/v1/mcp/approvals',
    expect.objectContaining({
      installationId: 'installation',
      componentId: 'mcp:linkeemem',
      packageDigest: 'digest',
      expectedRevision: null,
      headers: { Authorization: 'Bearer test-credential' }
    })
  );
  fireEvent.click(screen.getByRole('button', { name: '启用服务' }));
  await screen.findByRole('heading', { name: '插件已启用' });
  expect(apiCommand).toHaveBeenLastCalledWith(
    '/api/v1/standard-plugins/installations/installation/enable',
    { expectedControlVersion: 4 }
  );
});

it('only requests deletion of local package files after the user selects it', async () => {
  const fallback = vi.mocked(apiGet).getMockImplementation()!;
  vi.mocked(apiGet).mockImplementation((path, options) =>
    path === '/api/v1/standard-plugins/installations'
      ? Promise.resolve([{ ...snapshot, localFilesRemovable: true }] as never)
      : fallback(path, options)
  );
  show();
  fireEvent.click(await screen.findByRole('button', { name: '移除安装' }));
  const dialog = within(await screen.findByRole('dialog', { name: '移除安装' }));
  const removeFiles = dialog.getByRole('checkbox', {
    name: '同时删除 KeeCo 中的本地安装包和缓存文件'
  }) as HTMLInputElement;
  expect(removeFiles.checked).toBe(false);
  fireEvent.click(removeFiles);
  fireEvent.click(dialog.getByRole('button', { name: '移除安装' }));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/installations/installation/revoke',
      {
        expectedControlVersion: 3,
        removeLocalFiles: true
      }
    )
  );
});

it('scopes runtime dependency status to the managed installation and refreshes after activation', async () => {
  const installationId = '01960d4d-6400-7000-8000-000000000001';
  const report = { kind: 'tool', id: 'report', version: '^1.0.0' };
  const preview = { kind: 'service', id: 'preview', version: '^2.0.0', optional: true };
  const provider = {
    kind: 'service',
    id: 'preview',
    version: '2.1.0',
    packageKey: 'calendar-preview',
    installationId: '01960d4d-6400-7000-8000-000000000002',
    controlVersion: 1,
    digest: 'sha256:' + 'a'.repeat(64)
  };
  const reportProvider = { ...provider, ...report, version: '1.1.0' };
  let available = false;
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.endsWith('/runtime-capabilities')) {
      return {
        providers: available ? [provider, reportProvider] : [],
        dependencies: [
          {
            installationId,
            requires: report,
            ...(available ? { provider: reportProvider } : { provider: null, issue: 'inactive' })
          },
          {
            installationId,
            requires: preview,
            ...(available ? { provider } : { provider: null, issue: 'incompatible' })
          },
          {
            installationId: '01960d4d-6400-7000-8000-000000000003',
            requires: { ...report, id: 'unrelated' },
            provider: null,
            issue: 'missing'
          }
        ]
      } as never;
    }
    return [
      {
        ...snapshot,
        installation: { ...snapshot.installation, id: installationId },
        revision: {
          ...snapshot.revision,
          components: [
            {
              id: 'host',
              name: 'Calendar',
              kind: 'bundle-host',
              descriptor: { declaration: { requires: [report, preview] } }
            }
          ]
        }
      }
    ] as never;
  });
  show();
  const dependencies = within(await screen.findByLabelText('插件依赖'));
  expect(dependencies.getByText('report ^1.0.0')).toBeTruthy();
  expect(dependencies.queryByText(/unrelated/)).toBeNull();
  expect(dependencies.getByText(/已安装的版本不匹配/)).toBeTruthy();
  available = true;
  fireEvent.click(screen.getByRole('switch', { name: '启用插件' }));
  await screen.findByText('由 calendar-preview 2.1.0 提供');
  expect(screen.queryByText('report ^1.0.0')).toBeNull();
});
