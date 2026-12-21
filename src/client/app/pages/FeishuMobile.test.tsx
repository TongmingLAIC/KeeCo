import { afterEach, expect, it, vi } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import { FeishuMobile } from '@keeco/plugins/feishu/client/catalogDetail';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { requestMobileFeishu } from '@keeco/shared/api/mobileFeishu';
import { MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR } from '@keeco/contracts/mobile-native-bridge';

vi.mock('@keeco/shared/api/mobileDevice', () => ({ performMobileDeviceAction: vi.fn() }));
const id = '019a0245-3b42-7000-8000-000000000001';
const waiting = {
  phase: 'waiting',
  stage: 'consent',
  access: 'tasks',
  userCode: 'USER-123',
  retryInMs: 60_000,
  expiresAt: Date.now() + 300000,
  id
};
function bridge(responses: unknown[], minor = MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR) {
  const protocol = { major: 1, minor };
  const calls: unknown[] = [];
  vi.stubGlobal('__keecoNativeBridge', {
    request: async ({
      operation,
      key,
      payload
    }: {
      operation: string;
      key: string;
      payload: unknown;
    }) => {
      if (operation === 'host.describe')
        return {
          kind: 'result',
          key,
          protocol,
          result: {
            protocol,
            capabilities: { os_secure_storage: true, verified_mobile_runtime: true }
          }
        };
      if (operation !== 'feishu.personal') throw Error('unexpected operation');
      calls.push(payload);
      return { kind: 'result', key, protocol, result: responses.shift() };
    }
  });
  return calls;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('launches only the selected mobile grant and resumes once without an enterprise site', async () => {
  const calls = bridge([
    { phase: 'idle' },
    waiting,
    { phase: 'connected', id, label: '工作账号', access: 'tasks' },
    { phase: 'tasks', id, items: [{ guid: 'task-one', title: '准备材料' }] }
  ]);
  vi.mocked(performMobileDeviceAction).mockResolvedValue({ status: 'opened' });
  render(<FeishuMobile />);
  fireEvent.click(await screen.findByText('任务'));
  fireEvent.click(screen.getByRole('button', { name: '连接飞书账号' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开飞书 App' }));
  const verify = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=USER-123';
  expect(performMobileDeviceAction).toHaveBeenCalledWith('browser.open', {
    url:
      'https://applink.feishu.cn/client/web_url/open?mode=window&url=' + encodeURIComponent(verify)
  });
  fireEvent.click(screen.getByRole('button', { name: '打开飞书授权网页' }));
  expect(performMobileDeviceAction).toHaveBeenCalledWith('browser.open', { url: verify });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('工作账号');
  expect(screen.queryByText('飞书日历')).toBeNull();
  fireEvent.click(screen.getByText('我的飞书任务'));
  fireEvent.click(await screen.findByText('准备材料'));
  expect(performMobileDeviceAction).toHaveBeenCalledWith('browser.open', {
    url: 'https://applink.feishu.cn/client/todo/detail?guid=task-one&mode=app'
  });
  expect(calls).toEqual([
    { action: 'status' },
    { action: 'connect', access: 'tasks' },
    { action: 'poll', id },
    { action: 'tasks', id }
  ]);
});

it('clears expired attempts only by their current handle and honors the subsequent registration step', async () => {
  const calls = bridge([
    { phase: 'expired', id },
    { phase: 'idle' },
    { ...waiting, stage: 'application' },
    { phase: 'idle' }
  ]);
  render(<FeishuMobile />);
  fireEvent.click(await screen.findByText('重新连接'));
  fireEvent.click(await screen.findByText('连接飞书账号'));
  await screen.findByText('登记飞书应用');
  fireEvent.click(screen.getByText('取消授权'));
  await waitFor(() =>
    expect(calls).toEqual([
      { action: 'status' },
      { action: 'disconnect', id },
      { action: 'connect', access: 'both' },
      { action: 'disconnect', id }
    ])
  );
  await screen.findByText('连接飞书账号');
});

it('refuses old hosts before dispatch and refuses extra fields in bridge responses', async () => {
  const signal = new AbortController().signal;
  const calls = bridge([], 33);
  expect(await requestMobileFeishu({ action: 'status' }, signal)).toEqual({
    phase: 'error',
    reason: 'unavailable'
  });
  expect(calls).toEqual([]);
  bridge([{ ...waiting, deviceCode: 'not-for-ui' }]);
  await expect(requestMobileFeishu({ action: 'status' }, signal)).rejects.toThrow();
});

it('requests only explicitly selected chat access and hides ungranted calendar and tasks', async () => {
  const calls = bridge([
    { phase: 'idle' },
    { phase: 'connected', id, label: '文档账号', access: 'extra', groups: ['docs'] }
  ]);
  render(<FeishuMobile />);
  fireEvent.click(await screen.findByText('都不选'));
  const connect = screen.getByRole('button', { name: '连接飞书账号' });
  expect(connect.hasAttribute('disabled')).toBe(true);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '其他飞书读取权限' }));
  fireEvent.click(await screen.findByText('文档正文'));
  fireEvent.click(connect);
  await screen.findByText('文档账号');
  expect(screen.queryByText('飞书日历')).toBeNull();
  expect(screen.queryByText('我的飞书任务')).toBeNull();
  expect(screen.getByText(/会话已获准读取.*文档正文/)).toBeTruthy();
  expect(calls).toEqual([
    { action: 'status' },
    { action: 'connect', access: 'extra', groups: ['docs'] }
  ]);
});

it('keeps the explicit web authorization fallback when Feishu cannot handle the app link', async () => {
  bridge([waiting]);
  vi.mocked(performMobileDeviceAction).mockRejectedValueOnce(new Error('unavailable'));
  render(<FeishuMobile />);
  fireEvent.click(await screen.findByText('打开飞书 App'));
  await screen.findByText(/无法唤起飞书/);
  expect(screen.getByText('打开飞书授权网页')).toBeTruthy();
});
