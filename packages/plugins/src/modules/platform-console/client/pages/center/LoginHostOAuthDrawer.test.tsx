import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { afterEach, expect, it, vi } from 'vitest';
import type { LoginHost } from '@keeco/shared/api';
import { LoginHostOAuthDrawer } from './LoginHostOAuthDrawer';

const { settings, save, read } = vi.hoisted(() => ({
  settings: {
    provider: 'feishu',
    enabled: false,
    messagingEnabled: false,
    hasClientSecret: false,
    hasEventVerificationToken: false,
    hasEventEncryptKey: false
  },
  read: vi.fn(),
  save: vi.fn()
}));
vi.mock('@keeco/shared/hooks', () => ({
  useLoginHostOAuth: () => ({
    data: read() ?? settings,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useUpdateLoginHostOAuth: () => ({ mutateAsync: save, isPending: false })
}));
afterEach(() => {
  cleanup();
  read.mockReset();
  save.mockReset();
});

const host: LoginHost = {
  id: 'host-fixture',
  hostname: 'example.test',
  displayName: '测试 Host',
  isDefault: false,
  passwordEnabled: true,
  emailOtpEnabled: false,
  feishuEnabled: false,
  dingtalkEnabled: false,
  wecomEnabled: false,
  smtpHost: '',
  smtpPort: 587,
  smtpUsername: '',
  smtpFromAddress: '',
  smtpFromName: '',
  smtpUseTls: true,
  hasSmtpPassword: false,
  feishuOAuthReady: false,
  dingtalkOAuthReady: false,
  wecomOAuthReady: false
};

it('enables save on the first change and protects it when closing', async () => {
  const close = vi.fn();
  render(
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <App>
        <LoginHostOAuthDrawer host={host} onClose={close} />
      </App>
    </ComponentsProvider>
  );
  expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: 'App ID' }), {
    target: { value: 'draft-app' }
  });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  const discard = await screen.findByRole('button', { name: '放弃修改' });
  expect(discard.className).toContain('ant-btn-color-dangerous');
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull());
  expect((screen.getByRole('textbox', { name: 'App ID' }) as HTMLInputElement).value).toBe(
    'draft-app'
  );
  expect(save).not.toHaveBeenCalled();
  save.mockResolvedValueOnce({ ...settings, clientId: 'draft-app' });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(save.mock.lastCall?.[0]).toMatchObject({ clientId: 'draft-app' });
});

it('shows DingTalk and WeCom as unsupported without editable fields', async () => {
  render(
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <App>
        <LoginHostOAuthDrawer host={host} onClose={vi.fn()} />
      </App>
    </ComponentsProvider>
  );
  for (const [name, key] of [
    ['飞书', 'feishu'],
    ['钉钉', 'dingtalk'],
    ['企业微信', 'wecom']
  ]) {
    expect(
      screen.getByRole('tab', { name }).querySelector('[data-brand="' + key + '"] img')
    ).toBeTruthy();
  }
  fireEvent.click(screen.getByRole('tab', { name: '钉钉' }));
  await screen.findByText('登录页不提供钉钉登录，以下设置不会生效。');
  expect(screen.getAllByText('当前版本暂不支持').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('tab', { name: '企业微信' }));
  await screen.findByText('登录页不提供企业微信登录，以下设置不会生效。');
  expect(screen.getByRole('button', { name: '返回域名列表' })).toBeTruthy();
});

it('requires a working alternative before disabling the only login provider', async () => {
  const onlyFeishu = {
    ...host,
    passwordEnabled: false,
    feishuEnabled: true,
    feishuOAuthReady: true
  };
  read.mockReturnValue({
    ...settings,
    enabled: true,
    hasClientSecret: true,
    clientId: 'client',
    redirectUri: 'https://example.test/auth/callback/feishu'
  });
  render(
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <App>
        <LoginHostOAuthDrawer host={onlyFeishu} onClose={vi.fn()} />
      </App>
    </ComponentsProvider>
  );
  fireEvent.click(screen.getByRole('switch', { name: '启用 OAuth 登录' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('请先启用密码登录，再关闭飞书登录。');
  expect(save).not.toHaveBeenCalled();
});
