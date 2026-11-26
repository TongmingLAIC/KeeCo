import { feishuResourcesApi } from '@keeco/plugins/feishu/client/resourceApi';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FeishuCalendarAuthorization } from './FeishuCalendarAuthorization';

const dialog = vi.hoisted(() => ({ props: undefined as unknown }));
vi.mock('@keeco/plugins/feishu/client/resourceApi', () => ({
  feishuResourcesApi: { feishuAuthorization: vi.fn() }
}));
vi.mock('./ExternalAuthorization', () => ({
  ExternalAuthorization: (props: unknown) => {
    dialog.props = props;
    return <div role="dialog">授权</div>;
  }
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  dialog.props = undefined;
});
const required = {
  connectionId: 'original-connection',
  providerAppId: 'original-app',
  authMethod: 'oauth-pkce' as const,
  identityKind: 'user' as const,
  requestedScopes: ['calendar:calendar.event:update'],
  missingScopes: ['calendar:calendar.event:update'],
  status: 'active' as const,
  expiresAt: null
};
type Dialog = {
  onAuthorized(value: { connectionId: string; appId: string }): void;
  onClose(): void;
};
it('requests only the selected operation on the exact identity and verifies returned consent', async () => {
  vi.mocked(feishuResourcesApi.feishuAuthorization)
    .mockResolvedValueOnce(required)
    .mockResolvedValueOnce({ ...required, missingScopes: [] });
  render(<FeishuCalendarAuthorization installationId="installation" disabled={false} />);
  expect(feishuResourcesApi.feishuAuthorization).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '修改日程授权' }));
  await screen.findByRole('dialog');
  expect(feishuResourcesApi.feishuAuthorization).toHaveBeenCalledWith(
    'installation',
    undefined,
    'update'
  );
  expect(dialog.props).toMatchObject({
    connectionId: required.connectionId,
    appId: required.providerAppId,
    requestedScopes: required.requestedScopes
  });
  (dialog.props as Dialog).onAuthorized({
    connectionId: 'different',
    appId: required.providerAppId
  });
  expect(feishuResourcesApi.feishuAuthorization).toHaveBeenCalledTimes(1);
  (dialog.props as Dialog).onAuthorized({
    connectionId: required.connectionId,
    appId: required.providerAppId
  });
  await screen.findByText('飞书授权已具备所选范围；使用时仍需日程权限与日历访问权限。');
  expect(feishuResourcesApi.feishuAuthorization).toHaveBeenCalledTimes(2);
});
it('keeps incomplete consent visible and lets cancellation discard late completion', async () => {
  vi.mocked(feishuResourcesApi.feishuAuthorization).mockResolvedValue(required);
  render(<FeishuCalendarAuthorization installationId="installation" disabled={false} />);
  fireEvent.click(screen.getByRole('button', { name: '修改日程授权' }));
  await screen.findByRole('dialog');
  const original = dialog.props as Dialog;
  original.onClose();
  original.onAuthorized({ connectionId: required.connectionId, appId: required.providerAppId });
  expect(feishuResourcesApi.feishuAuthorization).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '修改日程授权' }));
  await screen.findByRole('dialog');
  (dialog.props as Dialog).onAuthorized({
    connectionId: required.connectionId,
    appId: required.providerAppId
  });
  await screen.findByRole('alert');
  expect(
    screen.queryByText('飞书授权已具备所选范围；使用时仍需日程权限与日历访问权限。')
  ).toBeNull();
});
it('ignores a late authorization requirement when the installation changes', async () => {
  let complete!: (value: typeof required) => void;
  vi.mocked(feishuResourcesApi.feishuAuthorization).mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    })
  );
  const view = render(<FeishuCalendarAuthorization installationId="first" disabled={false} />);
  fireEvent.click(screen.getByRole('button', { name: '删除日程授权' }));
  view.rerender(<FeishuCalendarAuthorization installationId="second" disabled={false} />);
  complete(required);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '删除日程授权' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  expect(screen.queryByRole('dialog')).toBeNull();
});
