import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { brandingApi, defaultBrandingProfile } from '@keeco/shared/branding';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { LoginHostBasicDrawer } from './LoginHostBasicDrawer';
import LoginHostsPage from './LoginHostsPage';

const { create, update, refetch, listState } = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  refetch: vi.fn(),
  listState: { error: null as ApiError | null, cached: false }
}));
const host: LoginHost = {
  id: 'existing-host',
  hostname: 'site.example.org',
  displayName: '主站',
  isDefault: true,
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
vi.mock('@keeco/shared/hooks', () => ({
  useLoginHosts: () => ({
    data: listState.error && !listState.cached ? undefined : { items: [host] },
    isLoading: false,
    isFetching: false,
    isError: Boolean(listState.error),
    error: listState.error,
    refetch
  }),
  useCreateLoginHost: () => ({ mutateAsync: create, isPending: false }),
  useUpdateLoginHost: () => ({ mutateAsync: update, isPending: false })
}));
vi.mock('./LoginHostOAuthDrawer', () => ({ LoginHostOAuthDrawer: () => null }));
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(brandingApi, 'manageProfile').mockResolvedValue(defaultBrandingProfile);
  listState.error = null;
  listState.cached = false;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function show(child: React.ReactNode) {
  render(
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <App>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>{child}</MemoryRouter>
        </QueryClientProvider>
      </App>
    </ComponentsProvider>
  );
}

it('rejects malformed or duplicate hosts and retains the draft after a concurrent conflict', async () => {
  create.mockRejectedValueOnce(new ApiError(409, 'conflict')).mockResolvedValueOnce({
    ...host,
    id: 'new-host',
    hostname: 'xn--fsqu00a.example.org',
    displayName: '合作入口',
    isDefault: false
  });
  show(<LoginHostsPage />);
  expect(brandingApi.manageProfile).toHaveBeenCalledWith(host.id);
  fireEvent.click(screen.getByRole('button', { name: '新建域名' }));
  const dialog = within(await screen.findByRole('dialog', { name: '新建域名' }));
  const hostname = dialog.getByRole('textbox', { name: '域名' });
  const displayName = dialog.getByRole('textbox', { name: '显示名称' });
  const submit = dialog.getByRole('button', { name: '创建并配置' });
  fireEvent.change(displayName, { target: { value: '合作入口' } });
  for (const name of ['https://a.test', 'a.test:443', 'a.test/help', '127.1', 'bad-.org']) {
    fireEvent.change(hostname, { target: { value: name } });
    fireEvent.click(submit);
    await dialog.findByText('请输入有效的主机名。');
  }
  fireEvent.change(hostname, { target: { value: 'SITE.EXAMPLE.ORG' } });
  fireEvent.click(submit);
  await dialog.findByText('此域名已存在，请检查后重新填写。');
  expect(create).not.toHaveBeenCalled();
  fireEvent.change(hostname, { target: { value: '已存在.example.org' } });
  fireEvent.click(submit);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  await dialog.findByText('此域名已存在，请检查后重新填写。');
  expect((displayName as HTMLInputElement).value).toBe('合作入口');
  fireEvent.change(hostname, { target: { value: '例子.example.org' } });
  fireEvent.click(submit);
  await screen.findByRole('dialog', { name: /域名基本信息.*合作入口/ });
  expect(create.mock.lastCall?.[0]).toMatchObject({
    hostname: 'xn--fsqu00a.example.org',
    displayName: '合作入口',
    passwordEnabled: true,
    isDefault: false
  });
});

it('keeps unsupported methods and stored mail settings read-only and sends them back unchanged', async () => {
  const stored: LoginHost = {
    ...host,
    emailOtpEnabled: true,
    smtpHost: 'smtp.example.org',
    smtpFromAddress: 'sender@example.org',
    hasSmtpPassword: true
  };
  update.mockResolvedValueOnce({ ...stored, displayName: '主站 2' });
  show(<LoginHostBasicDrawer host={stored} onClose={vi.fn()} />);
  expect((screen.getByRole('textbox', { name: '域名' }) as HTMLInputElement).readOnly).toBe(true);
  for (const name of ['邮箱验证码', '钉钉', '企业微信']) {
    expect((screen.getByRole('switch', { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  expect(screen.getByRole('switch', { name: '邮箱验证码' }).getAttribute('aria-checked')).toBe(
    'true'
  );
  expect(screen.getByText('smtp.example.org')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'SMTP 服务器' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '显示名称' }), {
    target: { value: '主站 2' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(update.mock.lastCall?.[0].body).toMatchObject({
    hostname: host.hostname,
    displayName: '主站 2',
    emailOtpEnabled: true,
    smtpHost: 'smtp.example.org',
    smtpFromAddress: 'sender@example.org'
  });
  expect(update.mock.lastCall?.[0].body).not.toHaveProperty('smtpPassword');
});

it('shows a localized permission error and keeps inputs when saving is forbidden', async () => {
  const close = vi.fn();
  update.mockRejectedValueOnce(
    new ApiError(403, 'Permission is required.', {
      error: { code: 'forbidden', message: 'Permission is required.' }
    })
  );
  show(<LoginHostBasicDrawer host={host} onClose={close} />);
  const displayName = screen.getByRole('textbox', { name: '显示名称' });
  fireEvent.change(displayName, { target: { value: '主站新名称' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('没有执行此操作的权限。');
  expect((displayName as HTMLInputElement).value).toBe('主站新名称');
  expect(close).not.toHaveBeenCalled();
});

it('blocks saving when every sign-in method would be turned off', async () => {
  const close = vi.fn();
  show(<LoginHostBasicDrawer host={host} onClose={close} />);
  fireEvent.click(screen.getByRole('switch', { name: '密码' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '至少保留一种登录方式' });
  expect(
    within(dialog).getByText('当前版本可用的登录方式是密码和飞书，请至少保留其中一种。')
  ).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '返回修改' }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: '至少保留一种登录方式' })).toBeNull()
  );
  expect(update).not.toHaveBeenCalled();
});

it('asks before transferring the default mark to another domain', async () => {
  const close = vi.fn();
  const secondary: LoginHost = {
    ...host,
    id: 'second-host',
    hostname: 'partners.example.org',
    displayName: '伙伴入口',
    isDefault: false
  };
  update.mockResolvedValueOnce({ ...secondary, isDefault: true });
  show(
    <LoginHostBasicDrawer host={secondary} currentDefaultHostname={host.hostname} onClose={close} />
  );
  fireEvent.click(screen.getByRole('switch', { name: '默认域名' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '更换默认域名？' });
  expect(within(dialog).getByText('将 partners.example.org 标记为默认域名。')).toBeTruthy();
  expect(within(dialog).getByText('原默认域名 site.example.org 将取消默认标记。')).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '保存变更' }));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(update.mock.lastCall?.[0].body).toMatchObject({
    isDefault: true,
    hostname: secondary.hostname
  });
});

it.each([false, true])(
  'hides hosts and write actions after a denied read with cached data %s',
  (cached) => {
    listState.cached = cached;
    listState.error = new ApiError(403, 'Permission is required.', {
      error: { code: 'forbidden', message: 'Permission is required.' }
    });
    show(<LoginHostsPage />);
    expect(screen.getByText('无权查看登录域名')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新建域名' })).toBeNull();
    expect(screen.queryByText('共 1 个域名')).toBeNull();
    expect(screen.queryByText('主站')).toBeNull();
  }
);

it('shows the load-failure state with a retry action for other errors', () => {
  listState.error = new ApiError(500, 'Service offline');
  show(<LoginHostsPage />);
  expect(screen.getByText('域名列表加载失败')).toBeTruthy();
  expect(screen.getByText('暂时无法获取域名列表，请重试。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  expect(screen.queryByText('共 1 个域名')).toBeNull();
});

it('opens the registered domain from a duplicate and stages method changes before saving', async () => {
  show(<LoginHostsPage />);
  fireEvent.click(screen.getByRole('button', { name: '新建域名' }));
  const createDialog = within(await screen.findByRole('dialog', { name: '新建域名' }));
  fireEvent.change(createDialog.getByRole('textbox', { name: '域名' }), {
    target: { value: host.hostname }
  });
  fireEvent.click(await createDialog.findByText('查看已有配置'));
  const editor = within(await screen.findByRole('dialog', { name: /域名基本信息/ }));
  expect((editor.getByRole('textbox', { name: '域名' }) as HTMLInputElement).value).toBe(
    host.hostname
  );
  fireEvent.click(editor.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('switch', { name: '飞书登录' }));
  const changes = within(await screen.findByRole('dialog', { name: /域名基本信息/ }));
  expect(changes.getByRole('switch', { name: '飞书' }).getAttribute('aria-checked')).toBe('true');
  expect(create).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('keeps password sign-in available until the selected Feishu app is ready', async () => {
  show(<LoginHostBasicDrawer host={host} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('switch', { name: '飞书' }));
  fireEvent.click(screen.getByRole('switch', { name: '密码' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const guard = await screen.findByRole('dialog', { name: '至少保留一种登录方式' });
  expect(within(guard).getByText('如需飞书登录，请先补全应用凭据和回调地址。')).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
});
