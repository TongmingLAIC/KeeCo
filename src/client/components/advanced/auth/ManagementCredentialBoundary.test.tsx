import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useContext, useState } from 'react';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ManagementDraftBoundary } from '@keeco/plugins/libraries/console/client/shells/ManagementDraftBoundary';
import { ManagementTabContext, useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createMemoryRouter,
  MemoryRouter,
  RouterProvider,
  useSearchParams
} from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { ManagementCredentialBoundary } from '@keeco/components/advanced/auth/ManagementCredentialBoundary';
import { ManagementSurfaceBoundary } from '@keeco/components/advanced/auth/ManagementSurfaceBoundary';
import { apiRequest } from '@keeco/shared/api/client';
import { reportServiceOutage, reportServiceReachable } from '@keeco/shared/api/serviceAvailability';
import { scopesChanged } from '@keeco/shared/auth/useManagementScopes';
import {
  credentialAudienceFor,
  MANAGEMENT_SESSION_EXPIRED,
  setManagementCredentialActive
} from '@keeco/shared/api/credentialAudience';

vi.mock('@keeco/shared/api/client', () => ({ apiRequest: vi.fn() }));
const scope = {
  tenantId: 'enterprise',
  userId: 'member',
  name: '示例企业',
  roles: ['tenant_admin']
};
const auth = {
  status: 'authenticated',
  user: {
    accountId: 'account',
    id: 'owner',
    tenantId: 'personal',
    name: 'Person',
    roles: [],
    productSurface: 'web'
  }
} as unknown as AuthContextValue;
function Content() {
  const user = useContext(AuthContext)?.user;
  return (
    <div data-testid="managed">
      {user?.accountId}:{user?.id}:{user?.tenantId}
    </div>
  );
}
function mount(
  value = auth,
  managementScope: 'tenant' | 'platform' = 'tenant',
  requestedTenant?: string
) {
  return render(
    <MemoryRouter>
      <AuthContext.Provider value={value}>
        <ManagementSurfaceBoundary>
          <ManagementCredentialBoundary
            scope={managementScope}
            requestedTenant={requestedTenant}
            marketPackageKey={'@keeco/plugins/' + managementScope + '-console'}
          >
            <Content />
          </ManagementCredentialBoundary>
        </ManagementSurfaceBoundary>
        <Content />
      </AuthContext.Provider>
    </MemoryRouter>
  );
}
afterEach(() => {
  cleanup();
  setManagementCredentialActive(false);
  vi.resetAllMocks();
});

describe('independent Web management credential boundary', () => {
  it('directs administrators of an uninstalled console to its market page without issuing a grant', async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      scopes: [],
      active: null,
      consolePlugins: [
        { installationScope: 'enterprise', packageKey: '@keeco/plugins/tenant-console' }
      ],
      consoleInstallations: [
        { tenantId: scope.tenantId, name: scope.name, revision: 1, installed: false }
      ]
    });
    mount(auth, 'tenant', scope.tenantId);
    await screen.findByRole('dialog', { name: '控制台暂不可用' });
    expect(screen.getByText('此空间尚未安装控制台。可在插件市场安装。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往插件市场' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Ftenant-console'
    );
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('does not suggest installing a console when the account lacks a management grant', async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      scopes: [],
      active: null,
      consoleInstallations: [{ tenantId: scope.tenantId, installed: true, revision: 3 }]
    });
    mount(auth, 'tenant', scope.tenantId);
    await screen.findByRole('dialog', { name: '暂无企业管理权限' });
    expect(screen.queryByText(/可在插件市场安装/)).toBeNull();
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('does not mount or issue a credential for an enterprise outside the verified scopes', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [scope], active: scope });
    mount(auth, 'tenant', 'another-enterprise');
    await screen.findByRole('dialog', { name: '暂无企业管理权限' });
    expect(screen.getByRole('link', { name: '前往插件市场' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Ftenant-console'
    );
    expect(screen.getAllByTestId('managed')).toHaveLength(1);
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('distinguishes a missing installed release from a missing grant', async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      scopes: [],
      active: null,
      platformConsoleInstalled: false,
      consoleInstallations: [
        { tenantId: '', name: '平台管理', installed: true, unavailable: true, revision: 2 }
      ]
    });
    mount(auth, 'platform');
    await screen.findByRole('dialog', { name: '控制台暂不可用' });
    expect(screen.getByText(/已安装的控制台版本暂不可用/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往插件市场' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fplatform-console'
    );
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('keeps drafts on unchanged or offline refresh, and replaces an upgraded installation', async () => {
    const current = (generation: string) => ({
      scopes: [scope],
      active: { ...scope, clientModule: { generation, installationId: 'installed' } }
    });
    vi.mocked(apiRequest)
      .mockResolvedValueOnce(current('first'))
      .mockResolvedValueOnce(current('first'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(current('second'));
    render(
      <MemoryRouter>
        <AuthContext.Provider value={auth}>
          <ManagementCredentialBoundary scope="tenant" toolbarInShell>
            <input aria-label="草稿" defaultValue="" />
          </ManagementCredentialBoundary>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    const field = (await screen.findByLabelText('草稿')) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '未保存' } });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(apiRequest).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('草稿')).toBe(field);
    await act(async () => {
      window.dispatchEvent(new Event(scopesChanged));
    });
    expect(screen.getByText(/暂时无法核实管理权限/)).toBeTruthy();
    expect(field.value).toBe('未保存');
    expect(screen.getByLabelText('草稿')).toBe(field);
    fireEvent.click(screen.getByRole('button', { name: '重新读取授权' }));
    await waitFor(() => expect(screen.getByLabelText('草稿')).not.toBe(field));
    expect(screen.queryByText(/暂时无法核实管理权限/)).toBeNull();
  });
  it('does not issue access to a different enterprise after the active installation disappears', async () => {
    const other = { ...scope, tenantId: 'other', userId: 'member-2' };
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope, other], active: scope })
      .mockResolvedValueOnce({ scopes: [other], active: null });
    mount();
    await screen.findByText('account:member:enterprise');
    await act(async () => {
      window.dispatchEvent(new Event(scopesChanged));
    });
    expect(screen.queryByText('account:member:enterprise')).toBeNull();
    expect(screen.getByRole('dialog', { name: '进入企业管理' })).toBeTruthy();
    expect(apiRequest).toHaveBeenCalledTimes(2);
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
  it('rechecks a pending focus response when a newer installation change arrives', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const verified = { scopes: [scope], active: scope };
    vi.mocked(apiRequest)
      .mockResolvedValueOnce(verified)
      .mockReturnValueOnce(pending.then(() => verified))
      .mockResolvedValueOnce({ scopes: [], active: null });
    mount();
    await screen.findByText('account:member:enterprise');
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event(scopesChanged));
      finish();
    });
    await screen.findByRole('dialog', { name: '暂无企业管理权限' });
    expect(screen.queryByText('account:member:enterprise')).toBeNull();
    expect(apiRequest).toHaveBeenCalledTimes(3);
  });
  it('does not substitute platform tenant.manage for the requested enterprise', async () => {
    const platform = { ...scope, tenantId: '', userId: 'platform-member', roles: ['system_admin'] };
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [platform, scope], active: platform });
    mount(auth, 'tenant', 'missing');
    await screen.findByRole('dialog', { name: '暂无企业管理权限' });
    expect(screen.getByRole('link', { name: '选择其他企业' }).getAttribute('href')).toBe(
      '/console'
    );
    expect(screen.getByRole('link', { name: '返回平台管理' }).getAttribute('href')).toBe(
      '/platform'
    );
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('keeps the active editor when the URL adds or removes the already verified tenant', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [scope], active: scope });
    const viewFor = (tenant?: string) => (
      <MemoryRouter>
        <AuthContext.Provider value={auth}>
          <ManagementCredentialBoundary scope="tenant" requestedTenant={tenant}>
            <input aria-label="草稿" defaultValue="" />
          </ManagementCredentialBoundary>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    const view = render(viewFor());
    const field = (await screen.findByLabelText('草稿')) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '尚未保存' } });
    view.rerender(viewFor(scope.tenantId));
    expect(screen.getByLabelText('草稿')).toBe(field);
    view.rerender(viewFor());
    expect(screen.getByLabelText('草稿')).toBe(field);
    expect(field.value).toBe('尚未保存');
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('recovers a first platform read without a cached row or a manual retry', async () => {
    const platform = { ...scope, tenantId: '', userId: 'platform-member', roles: ['system_admin'] };
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [platform], active: platform });
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('示例企业');
    function Directory() {
      const query = useQuery({ queryKey: ['tenants'], queryFn: read, retry: false });
      return <div>{query.data ?? query.status}</div>;
    }
    render(
      <MemoryRouter>
        <AuthContext.Provider value={auth}>
          <ManagementCredentialBoundary scope="platform" toolbarInShell>
            <Directory />
          </ManagementCredentialBoundary>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    await screen.findByText('error');
    vi.useFakeTimers();
    try {
      act(() => {
        reportServiceOutage();
        vi.advanceTimersToNextTimer();
        reportServiceReachable();
      });
    } finally {
      vi.useRealTimers();
    }
    await screen.findByText('示例企业');
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('discards the previous enterprise cache before mounting a new deep link', async () => {
    const second = { ...scope, tenantId: 'second', userId: 'second-member' };
    const observed = new Map<string, QueryClient>();
    function Probe() {
      const tenant = useContext(AuthContext)!.user!.tenantId;
      const client = useQueryClient();
      if (!tenant) throw new Error('Expected an enterprise management scope');
      observed.set(tenant, client);
      return (
        <div>
          {tenant}:{String(client.getQueryData(['summary']) ?? 'empty')}
        </div>
      );
    }
    const tree = (tenant: string) => (
      <MemoryRouter>
        <AuthContext.Provider value={auth}>
          <ManagementCredentialBoundary scope="tenant" requestedTenant={tenant}>
            <Probe />
          </ManagementCredentialBoundary>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope, second], active: scope })
      .mockResolvedValueOnce({ scopes: [scope, second], active: second });
    const view = render(tree(scope.tenantId));
    await screen.findByText('enterprise:empty');
    observed.get('enterprise')!.setQueryData(['summary'], 'enterprise facts');
    view.rerender(tree(second.tenantId));
    await screen.findByText('second:empty');
    expect(observed.get('enterprise')).not.toBe(observed.get('second'));
    expect(observed.get('enterprise')!.getQueryData(['summary'])).toBeUndefined();
  });
  it('shows the requested enterprise chooser even with a valid current grant', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [scope], active: scope });
    render(
      <MemoryRouter
        initialEntries={[{ pathname: '/console', state: { chooseManagementScope: true } }]}
      >
        <AuthContext.Provider value={auth}>
          <ManagementCredentialBoundary scope="tenant">
            <Content />
          </ManagementCredentialBoundary>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    await screen.findByRole('combobox', { name: '管理范围' });
    expect(screen.getByRole('dialog', { name: '进入企业管理' })).toBeTruthy();
    expect(screen.queryByTestId('managed')).toBeNull();
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
  it('keeps the console and its draft until a different scope is confirmed', async () => {
    const second = { ...scope, tenantId: 'second', name: '另一家企业', userId: 'second-member' };
    vi.mocked(apiRequest).mockImplementation(async (_path, options) =>
      options?.method === 'POST' ? { active: second } : { scopes: [second, scope], active: scope }
    );
    function Editor() {
      const toolbar = useContext(ManagementToolbarContext)!;
      const [draft, setDraft] = useState('');
      useManagementDraft(Boolean(draft));
      return (
        <>
          <button onClick={toolbar.chooseScope}>{toolbar.name}</button>
          <input
            aria-label="草稿"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </>
      );
    }
    function Console() {
      const [params] = useSearchParams();
      return (
        <ManagementCredentialBoundary
          scope="tenant"
          requestedTenant={params.get('tid') ?? undefined}
          toolbarInShell
        >
          <ManagementDraftBoundary currentKey="editor">
            <ManagementTabContext.Provider value={{ key: 'editor', label: '编辑页' }}>
              <Editor />
            </ManagementTabContext.Provider>
          </ManagementDraftBoundary>
        </ManagementCredentialBoundary>
      );
    }
    const router = createMemoryRouter([{ path: '/tenant', element: <Console /> }], {
      initialEntries: ['/tenant?tid=enterprise']
    });
    render(
      <AuthContext.Provider value={auth}>
        <RouterProvider router={router} />
      </AuthContext.Provider>
    );
    const editor = await screen.findByLabelText<HTMLInputElement>('草稿');
    fireEvent.change(editor, { target: { value: '未保存的内容' } });
    async function openPicker() {
      fireEvent.click(screen.getByRole('button', { name: scope.name }));
      return screen.findByRole('combobox', { name: '管理范围' });
    }
    await openPicker();
    expect(screen.getByRole('dialog', { name: '切换管理范围' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await openPicker();
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('草稿')).toBe(editor);
    expect(editor.value).toBe('未保存的内容');
    async function selectOther() {
      fireEvent.mouseDown(await openPicker());
      fireEvent.click(await screen.findByText(second.name));
      fireEvent.click(screen.getByRole('button', { name: '确定' }));
      return screen.findByRole('dialog', { name: '有未保存的修改' });
    }
    await selectOther();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(editor.value).toBe('未保存的内容');
    expect(router.state.location.search).toBe('?tid=enterprise');
    expect(vi.mocked(apiRequest).mock.calls.every(([, options]) => !options?.method)).toBe(true);
    await selectOther();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并切换' }));
    await screen.findByRole('button', { name: second.name });
    expect(router.state.location.search).toBe('?tid=second');
    expect(apiRequest).toHaveBeenLastCalledWith('/api/v1/auth/management-session', {
      method: 'POST',
      body: { tenantId: 'second' }
    });
  });
  it('refuses an issued principal different from the selected grant', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope], active: null })
      .mockResolvedValueOnce({ active: { ...scope, userId: 'other-member' } });
    mount(auth, 'tenant', scope.tenantId);
    await screen.findByRole('alert');
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
  it('explains platform denial without an enterprise selector and provides recovery', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [scope], active: null });
    mount(auth, 'platform');
    await screen.findByRole('dialog', { name: '暂无平台管理权限' });
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('进入管理')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新读取授权' }));
    await waitFor(() => expect(apiRequest).toHaveBeenCalledTimes(2));
  });
  it('shows a recoverable error without a perpetual loading message', async () => {
    vi.mocked(apiRequest).mockRejectedValueOnce(new Error('offline'));
    mount();
    await screen.findByRole('alert');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
  });
  it('never requests or mounts management in the application, even for an administrator', () => {
    mount({
      ...auth,
      user: { ...auth.user!, productSurface: 'application', roles: ['system_admin'] }
    });
    expect(apiRequest).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('managed')).toHaveLength(1);
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
  it('automatically issues a separate management credential from the existing login without a second password', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope], active: null })
      .mockResolvedValueOnce({ active: scope });
    mount();
    await screen.findByText('account:member:enterprise');
    expect(screen.getByText('account:owner:personal')).toBeTruthy();
    expect(apiRequest).toHaveBeenLastCalledWith('/api/v1/auth/management-session', {
      method: 'POST',
      body: { tenantId: 'enterprise' }
    });
    expect(credentialAudienceFor('/api/v1/users')).toBe('management');
    expect(credentialAudienceFor('/api/v1/runs')).toBe('use');
  });
  it('keeps management unmounted when the server refuses existing authority', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope], active: null })
      .mockRejectedValueOnce(new Error('denied'));
    mount();
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('账号密码')).toBeNull();
    expect(screen.getAllByTestId('managed')).toHaveLength(1);
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
  it('unmounts revoked management on a rejected request and does not retry that command', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope], active: scope })
      .mockResolvedValueOnce({ scopes: [], active: null });
    mount();
    await screen.findByText('account:member:enterprise');
    act(() => {
      window.dispatchEvent(new Event(MANAGEMENT_SESSION_EXPIRED));
    });
    await screen.findByRole('dialog', { name: '暂无企业管理权限' });
    expect(screen.getAllByTestId('managed')).toHaveLength(1);
    expect(apiRequest).toHaveBeenCalledTimes(2);
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
  it('does not expire the new console when a previous console finishes leaving', async () => {
    let finish!: () => void;
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ scopes: [scope], active: scope })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({});
          })
      )
      .mockResolvedValueOnce({ scopes: [scope], active: scope });
    const first = mount();
    fireEvent.click(await screen.findByRole('button', { name: /退出管理/ }));
    first.unmount();
    mount();
    await screen.findByText('account:member:enterprise');
    await act(async () => finish());
    expect(apiRequest).toHaveBeenCalledTimes(3);
    expect(screen.getByText('account:member:enterprise')).toBeTruthy();
  });
  it('releases the management selection when closed', async () => {
    vi.mocked(apiRequest).mockResolvedValueOnce({ scopes: [scope], active: scope });
    const view = mount();
    await waitFor(() => expect(credentialAudienceFor('/api/v1/users')).toBe('management'));
    view.unmount();
    expect(credentialAudienceFor('/api/v1/users')).toBe('use');
  });
});
