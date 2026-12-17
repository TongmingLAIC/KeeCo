import { apiGet } from '@keeco/shared/api/client';
import { beginManagementCredentialSelection } from '@keeco/shared/api/credentialAudience';
import { ApiError } from '@keeco/shared/api/errors';
import { setActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeishuChannelPermissions } from './FeishuChannelPermissions';

vi.mock('@keeco/shared/api/client', () => ({ apiGet: vi.fn() }));
const tenantId = 'enterprise';
const id = '01942917-da83-755a-baa1-ae439d65cd20';
const base = '/api/v1/standard-plugins/installations';
const host = {
  componentId: 'host',
  packageId: 'pkg',
  controlVersion: 2,
  resourceId: 'resource',
  released: false
};
const install = {
  installation: {
    id,
    tenantId,
    packageId: 'pkg',
    controlVersion: 2,
    scopeKind: 'tenant',
    scopeId: null,
    desiredState: 'enabled',
    observedState: 'active'
  },
  revision: {
    packageId: 'pkg',
    packageKey: '@keeco/plugins/feishu',
    owner: { kind: 'enterprise', id: tenantId }
  },
  control: { phase: 'idle', acquisitions: [host] },
  codeApproved: true
};
function report(identity = id) {
  return {
    identities: [{ id: identity, label: '服务', kind: 'app', clientId: 'cli_bot' }],
    selectedId: identity,
    features: [
      ['channel/receive-p2p', '单聊', 'p2p', 'legacy'],
      ['channel/receive-group-mention', '群聊', 'group'],
      ['channel/send-message', '发送', 'send'],
      ['directory/tenant', '核验企业', 'org']
    ].map(([id, title, ...scopes]) => ({
      id,
      title,
      appAuthorization: true,
      userAuthorization: false,
      requiredScopes: [],
      requiredScopeAlternatives: scopes.map((scope) => [scope])
    })),
    platform: {
      status: 'verified',
      clientId: 'cli_bot',
      checkedAt: '2026-12-17T00:00:00Z',
      scopes: [
        { scopeName: 'legacy', grantStatus: 1 },
        { scopeName: 'group', grantStatus: 1 },
        { scopeName: 'group', scopeType: 'tenant', grantStatus: 2 },
        { scopeName: 'send', scopeType: 'user', grantStatus: 1 },
        { scopeName: 'org', scopeType: 'tenant', grantStatus: 1 }
      ]
    }
  };
}
function view(accountId = 'account', scope = tenantId) {
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AuthContext.Provider
        value={
          {
            user: { kind: 'account', tenantId: scope, accountId, roles: ['tenant_admin'] }
          } as AuthContextValue
        }
      >
        <ManagementScopeContext.Provider value={{ tenantId: scope, kind: 'organization' }}>
          <FeishuChannelPermissions tenantId={tenantId} />
        </ManagementScopeContext.Provider>
      </AuthContext.Provider>
    </ConfigProvider>
  );
}

let release: () => void;
beforeEach(() => {
  release = beginManagementCredentialSelection(tenantId);
  setActiveTenantScope(tenantId);
});
afterEach(() => {
  cleanup();
  release();
  setActiveTenantScope(null);
  vi.resetAllMocks();
});
const inspect = () => fireEvent.click(screen.getByRole('button', { name: '检查消息权限' }));

it('checks only the requested app and distinguishes alternative, denied and user-only grants', async () => {
  vi.mocked(apiGet)
    .mockResolvedValueOnce([install])
    .mockResolvedValueOnce(report())
    .mockResolvedValueOnce([install])
    .mockRejectedValueOnce(new ApiError(403, 'private'));
  render(view());
  expect(apiGet).not.toHaveBeenCalled();
  inspect();
  await screen.findByText('cli_bot');
  expect(apiGet).toHaveBeenNthCalledWith(1, base, expect.objectContaining({ query: { tenantId } }));
  expect(apiGet).toHaveBeenNthCalledWith(
    2,
    base + '/' + id + '/feishu-permissions',
    expect.objectContaining({ query: { tenantId, identity: id } })
  );
  for (const [label, status] of [
    ['单聊', '已开通'],
    ['群聊', '未开通'],
    ['发送', '无法确认']
  ] as const)
    expect(screen.getByText(label).nextElementSibling?.textContent).toBe(status);
  expect(screen.queryByText('核验企业')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('cli_bot')).toBeNull();
  expect(screen.queryByText('private')).toBeNull();
});

it('uses the directory source without mixing channel scopes or user authorization', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce([install]).mockResolvedValueOnce(report('directory'));
  render(view());
  fireEvent.click(screen.getByRole('button', { name: '检查通讯录权限' }));
  await screen.findByText('核验企业');
  expect(apiGet).toHaveBeenLastCalledWith(
    base + '/' + id + '/feishu-permissions',
    expect.objectContaining({ query: { tenantId, identity: 'directory' } })
  );
  expect(screen.queryByText('单聊')).toBeNull();
});

it('does not check a disabled, stale, ambiguous or foreign installation', async () => {
  vi.mocked(apiGet)
    .mockResolvedValueOnce([
      { ...install, installation: { ...install.installation, desiredState: 'disabled' } },
      { ...install, control: { phase: 'idle', acquisitions: [{ ...host, controlVersion: 1 }] } },
      { ...install, installation: { ...install.installation, tenantId: 'other' } }
    ])
    .mockResolvedValueOnce([install, install]);
  render(view());
  inspect();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await screen.findByRole('alert');
  expect(apiGet).toHaveBeenCalledTimes(2);
  expect(vi.mocked(apiGet).mock.calls.every(([path]) => path === base)).toBe(true);
});

it('refuses a different management credential even when the page still shows the prior tenant', async () => {
  release = beginManagementCredentialSelection('other');
  render(view());
  inspect();
  await screen.findByRole('alert');
  expect(apiGet).not.toHaveBeenCalled();
});

it('allows cancellation before the installation lookup returns', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(apiGet).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    })
  );
  render(view());
  inspect();
  fireEvent.click(screen.getByRole('button', { name: /关\s*闭/ }));
  expect(vi.mocked(apiGet).mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve([install]));
  expect(apiGet).toHaveBeenCalledTimes(1);
});

it('rejects the wrong app and aborts late reads when the account changes', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(apiGet)
    .mockResolvedValueOnce([install])
    .mockResolvedValueOnce(report('directory'))
    .mockResolvedValueOnce([install])
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
  const page = render(view());
  inspect();
  await screen.findByRole('alert');
  expect(screen.queryByText('cli_bot')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(4));
  page.rerender(view('next'));
  expect(vi.mocked(apiGet).mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve(report()));
  expect(screen.queryByText('cli_bot')).toBeNull();
  page.rerender(view('next', 'other'));
  expect(screen.queryByRole('button', { name: '检查消息权限' })).toBeNull();
});
