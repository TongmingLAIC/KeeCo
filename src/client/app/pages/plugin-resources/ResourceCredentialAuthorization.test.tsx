import { feishuCredentialAuthorization } from '../../../../../packages/plugins/src/modules/feishu/src/client/credentialAuthorization';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConnectionIndexView } from '@keeco/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CredentialReferenceField } from '@keeco/plugins/connections/client/CredentialReferenceField';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';

const flow = vi.hoisted(() => ({
  complete: undefined as undefined | ((connection: ConnectionIndexView) => Promise<void>),
  close: undefined as undefined | (() => void)
}));
vi.mock('@keeco/plugins/feishu/client/ExternalAuthorization', () => ({
  ExternalAuthorization: (props: {
    onAuthorized: typeof flow.complete;
    onClose: typeof flow.close;
  }) => {
    flow.complete = props.onAuthorized;
    flow.close = props.onClose;
    return <div role="dialog" aria-label="飞书授权" />;
  }
}));
vi.mock('@keeco/shared/api/pluginResources', () => ({
  pluginResourcesApi: {
    credentialOptions: vi.fn(),
    issueCredentialReference: vi.fn(),
    revokeCredentialReference: vi.fn()
  }
}));
const connection: ConnectionIndexView = {
  connectionId: '019f0000-0000-7000-8000-000000000001',
  providerId: 'feishu',
  appId: '019f0000-0000-7000-8000-000000000002',
  externalAccountId: '019f0000-0000-7000-8000-000000000003',
  authMethod: 'oauth-pkce',
  grantedScopes: [],
  enabledOperations: [],
  status: 'active',
  credentialRevision: 1,
  expiresAt: null
};
const reference = '019f0000-0000-7000-8000-000000000004';
beforeEach(() => {
  vi.resetAllMocks();
  flow.complete = undefined;
  flow.close = undefined;
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    configurationKey: 'credential',
    authorizationProvider: 'feishu',
    options: [],
    selected: null
  });
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: reference
  });
});
afterEach(cleanup);
function mount() {
  const onChange = vi.fn(),
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (value: string | null = null) => (
    <QueryClientProvider client={client}>
      <CredentialReferenceField
        authorization={feishuCredentialAuthorization}
        itemId="item"
        configurationKey="credential"
        queryScope={['isolated']}
        label="飞书账号"
        value={value}
        disabled={false}
        onChange={onChange}
        onBusyChange={() => {}}
      />
    </QueryClientProvider>
  );
  const view = render(tree());
  return { onChange, change: () => view.rerender(tree(reference)) };
}
it('adopts the exact returned identity after consent without showing an empty selector or requiring manual refresh', async () => {
  const view = mount();
  fireEvent.click(await screen.findByRole('button', { name: '授权飞书' }));
  expect(screen.queryByRole('combobox')).toBeNull();
  await screen.findByRole('dialog');
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    configurationKey: 'credential',
    authorizationProvider: 'feishu',
    options: [
      { externalAuthorizationId: connection.connectionId, label: '飞书测试账号', available: true }
    ],
    selected: null
  });
  await act(() => flow.complete!(connection));
  await waitFor(() => expect(view.onChange).toHaveBeenCalledWith(reference));
  expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledExactlyOnceWith(
    'item',
    'credential',
    connection.connectionId
  );
});
it('never offers existing authorizations as an account selector and keeps the returned identity authoritative', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    configurationKey: 'credential',
    authorizationProvider: 'feishu',
    selected: null,
    options: [
      { externalAuthorizationId: connection.connectionId, label: '已有账号', available: true }
    ]
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '授权飞书' }));
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('已有账号')).toBeNull();
  expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
  await act(() => flow.complete!({ ...connection, connectionId: 'different-returned-account' }));
  await screen.findByText('授权已完成，账号状态尚未确认，请重试读取。');
  expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    configurationKey: 'credential',
    authorizationProvider: 'feishu',
    selected: null,
    options: [
      {
        externalAuthorizationId: 'different-returned-account',
        label: '飞书返回的账号',
        available: true
      }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '重新读取授权' }));
  await waitFor(() =>
    expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledExactlyOnceWith(
      'item',
      'credential',
      'different-returned-account'
    )
  );
});
it.each(['changed', 'cancelled'] as const)(
  'ignores consent completed after the installation draft was %s',
  async (kind) => {
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: '授权飞书' }));
    await screen.findByRole('dialog');
    const completed = flow.complete!;
    if (kind === 'changed') view.change();
    else act(() => flow.close!());
    await act(() => completed(connection));
    expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
    expect(view.onChange).not.toHaveBeenCalled();
  }
);
