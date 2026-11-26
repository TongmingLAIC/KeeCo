import { feishuCredentialAuthorization } from '../../feishu/src/client/credentialAuthorization';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';
import { beginConnectionAttempt } from '@keeco/plugins/connections/client/connectionAttempt';
vi.mock('@keeco/plugins/connections/client/connectionAttempt', async (original) => ({
  ...(await original<object>()),
  beginConnectionAttempt: vi.fn()
}));
import { CredentialReferenceField, CredentialSourceAccount } from './CredentialReferenceField';
vi.mock('@keeco/shared/api/pluginResources', () => ({
  pluginResourcesApi: {
    credentialOptions: vi.fn(),
    issueCredentialReference: vi.fn(),
    revokeCredentialReference: vi.fn()
  }
}));
const reference = '019f0000-0000-7000-8000-000000000001';
const authorization = '019f0000-0000-7000-8000-000000000002';
const options = {
  configurationKey: 'credential',
  options: [{ externalAuthorizationId: authorization, label: '已有服务授权', available: true }],
  selected: null
};
beforeEach(() => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue(options);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function mount(value: string | null = null, account: string | null = null) {
  const onChange = vi.fn(),
    onBusyChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (disabled = false, itemId = 'item') => (
    <QueryClientProvider client={client}>
      <CredentialSourceAccount.Provider value={account}>
        <CredentialReferenceField
          authorization={feishuCredentialAuthorization}
          itemId={itemId}
          configurationKey="credential"
          label="服务凭据"
          queryScope={['app-store', 'owner']}
          value={value}
          disabled={disabled}
          required
          onChange={onChange}
          onBusyChange={onBusyChange}
        />
      </CredentialSourceAccount.Provider>
    </QueryClientProvider>
  );
  const view = render(tree());
  return {
    ...view,
    client,
    onChange,
    onBusyChange,
    update: (disabled = false, item = 'item') => view.rerender(tree(disabled, item))
  };
}
async function select() {
  const select = await screen.findByRole('combobox', { name: '服务凭据' });
  await waitFor(() => expect((select as HTMLInputElement).disabled).toBe(false));
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByText('已有服务授权'));
}
it('selects an authorized option and returns only the server reference, never a manually entered key', async () => {
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: reference
  });
  const view = mount();
  await select();
  await waitFor(() => expect(view.onChange).toHaveBeenCalledWith(reference));
  expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledWith(
    'item',
    'credential',
    authorization
  );
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(view.onBusyChange).toHaveBeenCalledWith(true);
  expect(view.onBusyChange).toHaveBeenLastCalledWith(false);
});
it.each(['disabled', 'item'] as const)(
  'does not adopt a late issued reference after %s changes',
  async (change) => {
    let resolve!: (value: { secretRef: string }) => void;
    vi.mocked(pluginResourcesApi.issueCredentialReference).mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    const view = mount();
    await select();
    await waitFor(() =>
      expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledTimes(1)
    );
    view.update(change === 'disabled', change === 'item' ? 'other' : 'item');
    await act(async () => resolve({ secretRef: reference }));
    expect(view.onChange).not.toHaveBeenCalled();
  }
);
it('does not turn a metadata failure into an empty authorization list', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockRejectedValue(new Error('授权读取失败'));
  mount();
  await screen.findByText('授权读取失败');
  expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '重新读取授权' })).toBeTruthy();
});
it('requires explicit confirmation before revoking the selected reference and keeps it after a failed request', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    ...options,
    selected: {
      secretRef: reference,
      externalAuthorizationId: authorization,
      label: '已有服务授权',
      available: true
    }
  });
  vi.mocked(pluginResourcesApi.revokeCredentialReference).mockRejectedValue(
    new Error('暂未确认撤销结果')
  );
  const view = mount(reference);
  fireEvent.click(await screen.findByRole('button', { name: '撤销凭据引用' }));
  expect(pluginResourcesApi.revokeCredentialReference).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认撤销' }));
  await screen.findByText('暂未确认撤销结果');
  expect(view.onChange).not.toHaveBeenCalled();
  vi.mocked(pluginResourcesApi.revokeCredentialReference).mockResolvedValue({ revoked: true });
  fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
  await waitFor(() => expect(view.onChange).toHaveBeenCalledWith(null));
  expect(pluginResourcesApi.revokeCredentialReference).toHaveBeenLastCalledWith(reference);
});

it('does not adopt an issued reference when the option becomes unavailable before the response', async () => {
  let resolve!: (value: { secretRef: string }) => void;
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  const view = mount();
  await select();
  await waitFor(() => expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledTimes(1));
  await act(async () => {
    view.client.setQueryData(
      ['app-store', 'owner', 'credential-options', 'item', 'credential', null],
      { ...options, options: options.options.map((option) => ({ ...option, available: false })) }
    );
    resolve({ secretRef: reference });
  });
  expect(view.onChange).not.toHaveBeenCalled();
});

it('reissues a revoked reference when the user selects the same still-active external authorization', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    ...options,
    selected: {
      secretRef: reference,
      externalAuthorizationId: authorization,
      label: '已有服务授权',
      available: false
    }
  });
  const replacement = '019f0000-0000-7000-8000-000000000003';
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: replacement
  });
  const view = mount(reference);
  await screen.findByText('已选授权不可用，请重新选择。');
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '服务凭据' }));
  const labels = await screen.findAllByText('已有服务授权');
  fireEvent.click(labels[labels.length - 1]!);
  await waitFor(() => expect(view.onChange).toHaveBeenCalledWith(replacement));
  expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledWith(
    'item',
    'credential',
    authorization
  );
  expect(pluginResourcesApi.revokeCredentialReference).not.toHaveBeenCalled();
});

it('opens original Feishu authorization in place and keeps the selected reference after an authorization failure', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    ...options,
    authorizationProvider: 'feishu',
    selected: {
      secretRef: reference,
      externalAuthorizationId: authorization,
      label: '已有服务授权',
      available: true
    }
  });
  vi.mocked(beginConnectionAttempt).mockRejectedValue(new Error('授权发起失败'));
  const view = mount(reference);
  fireEvent.click(await screen.findByRole('button', { name: '更换飞书账号' }));
  await screen.findByRole('dialog', { name: '飞书授权' });
  await screen.findByText('授权发起失败');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(beginConnectionAttempt).toHaveBeenCalledTimes(2));
  expect(view.onChange).not.toHaveBeenCalled();
  expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
});

it('offers only the selected personal account when assigning a Feishu calendar source', async () => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockResolvedValue({
    ...options,
    authorizationProvider: 'feishu',
    options: [
      ...options.options,
      { externalAuthorizationId: reference, label: '另一个飞书账号', available: true }
    ]
  });
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: reference
  });
  const view = mount(null, authorization);
  const selectBox = await screen.findByRole('combobox', { name: '服务凭据' });
  fireEvent.mouseDown(selectBox);
  expect(screen.queryByText('另一个飞书账号')).toBeNull();
  fireEvent.click(await screen.findByText('已有服务授权'));
  await waitFor(() => expect(view.onChange).toHaveBeenCalledWith(reference));
  expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledWith(
    'item',
    'credential',
    authorization
  );
  expect(beginConnectionAttempt).not.toHaveBeenCalled();
});
