import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AccountConnectionCode } from '@keeco/plugins/connections/client/AccountConnectionCode';
import { ApiError } from '@keeco/shared/api/errors';
const { request, copy } = vi.hoisted(() => ({ request: vi.fn(), copy: vi.fn() }));
vi.mock('@keeco/components/basic', async (original) => ({
  ...(await original<typeof import('@keeco/components/basic')>()),
  copyTextToClipboard: copy,
  QRCode: () => <div aria-label="连接二维码" />,
  Modal: ({
    open,
    onCancel,
    children,
    footer
  }: {
    open: boolean;
    onCancel(): void;
    children: import('react').ReactNode;
    footer: import('react').ReactNode;
  }) =>
    open ? (
      <div role="dialog">
        <button aria-label="Close" onClick={onCancel} />
        {children}
        {footer}
      </div>
    ) : null
}));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const code = {
  authorizationCode: 'keeco-connect:ZXhhbXBsZQ',
  invitationId: 'invitation',
  accountId: 'account',
  displayName: '我的账号',
  expiresAt: '2030-01-01T00:00:00Z'
};
beforeEach(() => {
  request.mockReset();
  copy.mockReset();
});
const issue = async (shown = '我的账号') => {
  render(<AccountConnectionCode />);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '扫码连接其他设备' }));
  await screen.findByText(shown);
};
it('creates a code on request, offers direct copy and revokes it before closing', async () => {
  request.mockResolvedValueOnce(code).mockResolvedValueOnce(undefined);
  copy.mockResolvedValueOnce(true);
  await issue();
  const copyButton = screen.getByRole('button', { name: '复制连接码' });
  expect(copyButton.classList.contains('ant-btn-primary')).toBe(true);
  fireEvent.click(copyButton);
  await screen.findByText('已复制');
  expect(copy).toHaveBeenCalledWith(code.authorizationCode);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      '/api/v1/connectors/devices/pairing/invitations/revoke',
      { method: 'POST', body: { invitationId: 'invitation' } }
    )
  );
});
it('lets a consumed code close without revoking the connected device', async () => {
  request
    .mockResolvedValueOnce(code)
    .mockRejectedValueOnce(
      new ApiError(409, 'already used', { error: { code: 'PAIRING_ALREADY_USED' } })
    );
  await issue();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByText('我的账号')).toBeNull());
  expect(screen.queryByText('already used')).toBeNull();
  expect(request.mock.calls.some(([path]) => String(path).includes('device-access/'))).toBe(false);
});
it('keeps failed revocation recoverable rather than pretending the code was revoked', async () => {
  request.mockResolvedValueOnce(code).mockRejectedValueOnce(new Error('网络断开'));
  await issue();
  fireEvent.click(screen.getByRole('button', { name: '撤销连接码' }));
  await screen.findByText('网络断开');
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('button', { name: '撤销连接码' })).toBeTruthy();
});
it('does not display an expired QR and allows a replacement', async () => {
  request.mockResolvedValueOnce({ ...code, expiresAt: '2020-01-01T00:00:00Z' });
  await issue('连接码已过期');
  expect(screen.queryByText('我的账号')).toBeNull();
  expect(screen.queryByRole('button', { name: '复制连接码' })).toBeNull();
  expect(screen.getByRole('button', { name: '生成连接二维码' })).toBeTruthy();
});
