import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TencentConnectionDialog } from '../../../../packages/plugins/src/modules/meeting-agenda/client/tencent-connection';
const state = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), phase: 'idle' }));
vi.mock('@keeco/shared/api/client', () => ({ apiGet: state.get, apiCommand: state.command }));
beforeEach(() => {
  vi.clearAllMocks();
  state.phase = 'idle';
  vi.spyOn(window, 'open').mockReturnValue(null);
  state.get.mockImplementation(async () => ({
    available: true,
    phase: state.phase,
    connections:
      state.phase === 'connected' ? [{ id: 'server-id', label: 'Account', status: 'active' }] : [],
    ...(state.phase === 'pending'
      ? {
          authorizeUrl:
            'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=testonly'
        }
      : {})
  }));
  state.command.mockImplementation(async (_path, body) => {
    if (body.action === 'authorize') state.phase = 'pending';
    if (body.action === 'cancel' || body.action === 'disconnect') state.phase = 'idle';
    return {};
  });
});
it('offers direct authorization, retains the official link, cancels, and allows retry without passwords', async () => {
  render(
    <TencentConnectionDialog
      onClose={() => {}}
      onConnected={async () => {}}
      assertActive={() => {}}
    />
  );
  const button = await screen.findByRole('button', { name: '授权腾讯会议' });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  expect((await screen.findByRole('link', { name: '打开腾讯会议授权' })).getAttribute('href')).toBe(
    'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=testonly'
  );
  expect(screen.queryByLabelText('日历同步密码')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消授权' }));
  await screen.findByRole('button', { name: '授权腾讯会议' });
  expect(state.command).toHaveBeenCalledWith('/api/v1/connectors/tencent-meeting', {
    action: 'cancel'
  });
});
it('retains an authorized connection after a failed sync, then retries and closes on success', async () => {
  state.phase = 'connected';
  const close = vi.fn(),
    connected = vi.fn(async () => {});
  state.command.mockRejectedValueOnce(new Error('同步失败'));
  render(
    <TencentConnectionDialog onClose={close} onConnected={connected} assertActive={() => {}} />
  );
  fireEvent.click(await screen.findByRole('button', { name: '同步会议' }));
  await screen.findByText('同步失败');
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '同步会议' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(connected).toHaveBeenCalledOnce();
});

it('opens the official URL automatically in the tab reserved by the authorization click', async () => {
  const replace = vi.fn(),
    close = vi.fn();
  vi.mocked(window.open).mockReturnValue({
    opener: window,
    closed: false,
    location: { replace },
    close
  } as unknown as Window);
  render(
    <TencentConnectionDialog
      onClose={() => {}}
      onConnected={async () => {}}
      assertActive={() => {}}
    />
  );
  const authorize = await screen.findByRole('button', { name: '授权腾讯会议' });
  await waitFor(() => expect((authorize as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(authorize);
  await waitFor(() =>
    expect(replace).toHaveBeenCalledWith(
      'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=testonly'
    )
  );
  expect(window.open).toHaveBeenCalledOnce();
  expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
  expect(close).not.toHaveBeenCalled();
});

it('shows the Tencent plugin permission review without beginning the external authorization', async () => {
  const close = vi.fn();
  render(
    <TencentConnectionDialog
      returnAfterAuthorization
      onClose={close}
      onConnected={async () => {}}
      assertActive={() => {}}
    />
  );
  await screen.findByRole('button', { name: '前往授权' });
  expect(screen.getByText('涉及用户信息、会议及录制管理。')).toBeTruthy();
  expect(screen.getByText('KeeCo 仅读取日程')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(window.open).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
});

it('does not reopen an ambiguous Tencent Meeting consent address', async () => {
  state.get.mockResolvedValue({
    available: true,
    phase: 'pending',
    connections: [],
    authorizeUrl:
      'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=example&code=second'
  });
  render(
    <TencentConnectionDialog
      returnAfterAuthorization
      onClose={vi.fn()}
      onConnected={async () => {}}
      assertActive={() => {}}
    />
  );
  await screen.findByRole('button', { name: '检查状态' });
  expect(screen.queryByRole('link', { name: '打开腾讯会议授权' })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});
