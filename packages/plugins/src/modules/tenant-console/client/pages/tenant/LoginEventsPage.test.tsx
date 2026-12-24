import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LoginEventsPage from './LoginEventsPage';

const { loginEventsHook, usersHook } = vi.hoisted(() => ({
  loginEventsHook: vi.fn(),
  usersHook: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({
  useLoginEventsTable: (...args: unknown[]) => {
    const events = loginEventsHook(...args) ?? [];
    return {
      data: { data: events, pagination: { current: 1, pageSize: 20, total: events.length } },
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useUsersTable: (...args: unknown[]) => {
    usersHook(...args);
    return {
      data: { data: [], pagination: { current: 1, pageSize: 20, total: 0 } },
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  }
}));

describe('LoginEventsPage', () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
    loginEventsHook.mockReset();
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  it('owns the login record workflow without loading the user list', () => {
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/login-events?logins_member=member-a']}>
          <LoginEventsPage />
        </MemoryRouter>
      </AntdApp>
    );

    expect(document.querySelector('[role="tab"]')).toBeNull();
    expect(screen.getByPlaceholderText('搜索登录账号')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '查询' })).toBeNull();
    expect(screen.getByText('暂无登录记录')).toBeTruthy();
    expect(loginEventsHook).toHaveBeenCalledWith(expect.objectContaining({ userId: 'member-a' }));
    fireEvent.click(screen.getByRole('button', { name: '失败' }));
    expect(loginEventsHook).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 'member-a', result: 'failure' })
    );
    fireEvent.click(screen.getByRole('button', { name: '全部结果' }));
    expect(loginEventsHook).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 'member-a', result: undefined })
    );
    const clearMember = screen.getAllByText('查看全部登录记录')[0].closest('button');
    expect(clearMember).toBeInstanceOf(HTMLButtonElement);
    fireEvent.click(clearMember!);
    expect(loginEventsHook).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: undefined })
    );
    expect(usersHook).not.toHaveBeenCalled();
  }, 15000);

  it('keeps network details in the failure drawer and links to the right member', async () => {
    loginEventsHook.mockReturnValue([
      {
        id: 'login-1',
        userId: 'member-a',
        account: 'user@example.org',
        occurredAt: new Date(Date.now() - 10000).toISOString(),
        method: 'password',
        result: 'failure',
        reason: 'invalid_credentials',
        ipAddress: '192.0.2.31',
        surface: 'app',
        browser: 'Chrome',
        operatingSystem: 'macOS',
        deviceType: 'desktop',
        failureCount: 1,
        remainingAttempts: 4,
        userAgent: 'Test browser',
        requestId: 'req-1'
      }
    ]);
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/login-events?tid=Tenant123456']}>
          <LoginEventsPage />
        </MemoryRouter>
      </AntdApp>
    );
    expect(screen.getByText('刚刚')).toBeTruthy();
    expect(screen.queryByText('192.0.2.31')).toBeNull();
    // The failure drawer names why a login failed (密码错误); the list is where
    // a reviewer scans for anomalies, so the row must not drop the reason.
    expect(screen.getByText('密码错误')).toBeTruthy();
    fireEvent.click(screen.getByText('user@example.org'));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText('登录失败详情')).toBeTruthy();
    expect(drawer.getByText('密码错误')).toBeTruthy();
    expect(drawer.getByText('192.0.2.31')).toBeTruthy();
    expect(drawer.getByText('macOS · Chrome')).toBeTruthy();
    const member = new URL(
      (drawer.getByRole('link', { name: '查看成员' }) as HTMLAnchorElement).href
    );
    expect(member.pathname).toBe('/console/users');
    expect(member.searchParams.get('users_member')).toBe('member-a');
    expect(member.searchParams.get('tid')).toBe('Tenant123456');
    fireEvent.click(drawer.getByText('更多登录信息'));
    expect(drawer.getByText('req-1')).toBeTruthy();
    expect(drawer.getByText('剩余尝试次数')).toBeTruthy();
  });

  it('explains a Feishu sign-in that failed on its OAuth state', async () => {
    loginEventsHook.mockReturnValue([
      {
        id: 'login-2',
        userId: 'member-a',
        account: 'user@example.org',
        occurredAt: new Date(Date.now() - 10000).toISOString(),
        method: 'feishu',
        result: 'failure',
        reason: 'oauth_state_invalid',
        ipAddress: '192.0.2.31',
        surface: 'app',
        browser: 'Chrome',
        operatingSystem: 'macOS',
        deviceType: 'desktop',
        failureCount: 1,
        remainingAttempts: 4,
        userAgent: 'Test browser',
        requestId: 'req-2'
      }
    ]);
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/login-events?tid=Tenant123456']}>
          <LoginEventsPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(await screen.findByText('user@example.org'));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText('登录状态已失效，请重试')).toBeTruthy();
    expect(drawer.queryByText('登录未完成')).toBeNull();
  });

  it.each([
    ['feishu_exchange_failed', '飞书授权码校验失败'],
    ['feishu_identity_failed', '飞书身份信息读取失败'],
    ['external_identity_unbound', '飞书身份未关联账号'],
    ['verified_email_required', '飞书未返回有效邮箱'],
    ['email_already_registered', '邮箱已被注册'],
    ['external_identity_already_bound', '飞书身份已关联其他账号'],
    ['external_identity_org_mismatch', '飞书企业身份不一致'],
    ['local_account_binding_forbidden', '本地默认账号禁止绑定飞书'],
    ['account_backend_unavailable', '账号服务暂不可用']
  ])('names the Feishu failure %s instead of the generic fallback', async (reason, label) => {
    loginEventsHook.mockReturnValue([
      {
        id: 'login-3',
        userId: 'member-a',
        account: 'user@example.org',
        occurredAt: new Date(Date.now() - 10000).toISOString(),
        method: 'feishu',
        result: 'failure',
        reason,
        ipAddress: '192.0.2.31',
        surface: 'app',
        browser: 'Chrome',
        operatingSystem: 'macOS',
        deviceType: 'desktop',
        failureCount: 1,
        remainingAttempts: 4,
        userAgent: 'Test browser',
        requestId: 'req-3'
      }
    ]);
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/login-events?tid=Tenant123456']}>
          <LoginEventsPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(await screen.findByText('user@example.org'));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText(label)).toBeTruthy();
    expect(drawer.queryByText('登录未完成')).toBeNull();
  });
});
