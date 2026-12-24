// @vitest-environment-options {"url":"https://company.example/"}
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { createMemoryRouter, Link, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ManagementTabContext } from '@keeco/shared/auth/managementDrafts';
import { ManagementDraftBoundary } from '@keeco/plugins/libraries/console/client/shells/ManagementDraftBoundary';
import { MemberAccountId } from './MemberAccountId';
import UserManagementPage from './UserManagementPage';
import { apiGet, apiRequest } from '@keeco/shared/api/client';
vi.mock('@keeco/shared/api/client', async () => ({
  ...(await vi.importActual('@keeco/shared/api/client')),
  apiGet: vi.fn(),
  apiRequest: vi.fn()
}));

const { createUserMutate, deliveryMutate, loginEventsHook, member, restoreMember, moveMember } =
  vi.hoisted(() => ({
    createUserMutate: vi.fn(),
    deliveryMutate: vi.fn(),
    loginEventsHook: vi.fn(),
    member: { status: 'active', teamId: 'leaf' as string | null },
    moveMember: vi.fn(),
    restoreMember: vi.fn()
  }));

vi.mock('@keeco/shared/auth', async () => ({
  ...(await vi.importActual('@keeco/shared/auth')),
  useCurrentUser: () => ({ id: 'operator' }),
  useCan: () => true
}));

vi.mock('@keeco/shared/hooks', () => ({
  useMoveTeamMembers: () => ({ mutateAsync: moveMember, isPending: false }),
  useRoleGovernance: () => ({ data: { roles: [] } }),
  useUpdateUserRoles: () => ({ mutateAsync: vi.fn() }),
  useUsersTable: () => ({
    data: {
      data: [
        {
          id: 'user-1',
          tenantId: 'Tenant123456',
          email: 'user@example.com',
          displayName: '测试用户',
          status: member.status,
          teamId: member.teamId,
          teamName: '后端团队',
          roles: ['member'],
          teamPath: '研发中心 / 平台组 / 后端团队',
          lastLoginAt: null,
          passwordResetRequired: true,
          loginFailureCount: 0,
          createdAt: '2026-07-16T00:00:00Z',
          updatedAt: '2026-07-16T00:00:00Z'
        }
      ],
      pagination: { current: 1, pageSize: 20, total: 1 }
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useLoginEventsTable: (...args: unknown[]) => {
    loginEventsHook(...args);
    return {
      data: { data: [], pagination: { current: 1, pageSize: 20, total: 0 } },
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useTeams: () => ({
    data: [
      { id: 'root', name: '研发中心', status: 'active' },
      { id: 'mid', name: '平台组', parentTeamId: 'root' },
      { id: 'leaf', name: '后端团队', parentTeamId: 'mid' }
    ],
    isLoading: false,
    error: null
  }),
  useDefaultInitialPasswordStatus: () => ({
    data: { configured: false },
    isLoading: false,
    error: null
  }),
  useCreateUser: () => ({ mutateAsync: createUserMutate, isPending: false }),
  useUserDelivery: () => ({
    mutateAsync: deliveryMutate,
    isPending: false,
    reset: vi.fn()
  }),
  useResetUserPassword: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useClearUserLoginFailures: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSuspendUser: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRestoreUser: () => ({ mutateAsync: restoreMember, isPending: false })
}));

describe('UserManagementPage', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    member.status = 'active';
    member.teamId = 'leaf';
    vi.mocked(apiGet).mockResolvedValue({ accountId: '01a1b3ec-a610-76c1-b261-a32a67281d0c' });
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

  it('shows a concise user workflow with the complete team path', () => {
    render(
      <AntdApp>
        <ManagementToolbarContext.Provider
          value={{ name: '星河科技', busy: false, chooseScope: vi.fn(async () => undefined) }}
        >
          <MemoryRouter initialEntries={['/tenant/users?tid=Tenant123456']}>
            <UserManagementPage />
          </MemoryRouter>
        </ManagementToolbarContext.Provider>
      </AntdApp>
    );
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText('统一管理租户用户、登录安全状态与登录记录。')).toBeNull();
    expect(screen.getByRole('button', { name: '邀请成员' })).toBeTruthy();
    expect(screen.getByText('星河科技')).toBeTruthy();
    const record = screen.getByRole('navigation', { name: '成员记录' });
    expect(
      within(record)
        .getByRole('link', { name: '研发中心 / 平台组 / 后端团队' })
        .getAttribute('href')
    ).toBe('/tenant/teams?tid=Tenant123456&team=leaf&teamView=manage');
    expect(record.textContent).toContain('user@example.com');
    expect(record.textContent).toContain('团队：研发中心 / 平台组 / 后端团队');
    expect(record.textContent).toContain('企业角色：成员');
    expect(record.textContent).toContain('启用');
    expect(record.textContent).toContain('最近登录：尚未登录');
    expect(record.textContent).not.toContain('…');
    expect(screen.getByText('当前显示 1 条记录')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '查询' })).toBeNull();
    expect(loginEventsHook).not.toHaveBeenCalled();
  });

  it('opens a member from the list and returns to it', async () => {
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    expect(screen.getByRole('link', { name: /后端团队/ }).getAttribute('href')).toBe(
      '/console/teams?tid=Tenant123456&team=leaf&teamView=manage'
    );
    fireEvent.click(screen.getByRole('link', { name: '测试用户' }));
    expect(await screen.findByRole('heading', { name: '测试用户' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    expect(await screen.findByRole('link', { name: '测试用户' })).toBeTruthy();
  });

  it('uses the member search from the restored detail tab', async () => {
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?users_q=other']}>
          <Link to="/console/users?users_q=user&users_member=user-1">成员详情</Link>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('link', { name: '成员详情' }));
    fireEvent.click(await screen.findByRole('button', { name: '返回用户列表' }));
    expect(await screen.findByDisplayValue('user')).toBeTruthy();
  });

  it('guards role changes on leaving the member tab and releases the guard on cancel', async () => {
    const router = createMemoryRouter(
      [
        {
          path: '/console/users',
          element: (
            <ManagementDraftBoundary currentKey="member">
              <ManagementTabContext.Provider value={{ key: 'member', label: '成员详情' }}>
                <UserManagementPage />
              </ManagementTabContext.Provider>
            </ManagementDraftBoundary>
          )
        }
      ],
      { initialEntries: ['/console/users?users_member=user-1'] }
    );
    render(
      <AntdApp>
        <RouterProvider router={router} />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '修改企业角色' }));
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    fireEvent.click(await screen.findByRole('link', { name: '测试用户' }));
    fireEvent.click(await screen.findByRole('button', { name: '修改企业角色' }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: '企业角色' }), {
      key: 'Backspace',
      keyCode: 8
    });
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
    fireEvent.click(screen.getByRole('button', { name: /取\s*消/ }));
    fireEvent.click(screen.getByRole('button', { name: '返回用户列表' }));
    expect(await screen.findByRole('link', { name: '测试用户' })).toBeTruthy();
  });

  it('invites an existing account instead of setting a shared initial password', async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      id: 'invitation',
      code: 'synthetic-invitation',
      expiresAt: '2030-01-01T00:00:00Z'
    });
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/tenant/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    expect(apiRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '邀请成员' }));
    expect(screen.queryByLabelText('租户初始密码')).toBeNull();
    expect(apiRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '仅生成链接' }));
    await waitFor(() =>
      expect(apiRequest).toHaveBeenCalledWith('/api/v1/enterprise-codes', {
        method: 'POST',
        body: expect.objectContaining({ label: '成员邀请', expiresAt: expect.any(String) })
      })
    );
    expect(createUserMutate).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '复制邀请链接' })).toBeTruthy();
  });

  it('prepares a private invitation draft without creating an account or assigning access', async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      id: 'invitation',
      code: 'synthetic-invitation',
      expiresAt: '2030-01-01T00:00:00Z'
    });
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '邀请成员' }));
    const email = screen.getByLabelText('成员邮箱');
    fireEvent.change(email, { target: { value: 'invalid' } });
    fireEvent.click(screen.getByRole('button', { name: '生成邮件邀请' }));
    expect(apiRequest).not.toHaveBeenCalled();
    fireEvent.change(email, { target: { value: 'lin+demo@example.org' } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: '所属团队' }), {
      key: 'ArrowDown',
      which: 40,
      keyCode: 40
    });
    fireEvent.click(await screen.findByText('研发中心'));
    fireEvent.click(screen.getByRole('button', { name: '生成邮件邀请' }));
    const mail = await screen.findByRole('link', { name: '打开邀请邮件' });
    const draft = new URL(mail.getAttribute('href')!);
    expect(decodeURIComponent(draft.pathname)).toBe('lin+demo@example.org');
    expect(draft.searchParams.get('body')).toContain('研发中心');
    expect(draft.searchParams.get('body')).toContain('普通成员');
    expect(draft.searchParams.get('body')).toContain('#enterprise=synthetic-invitation');
    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(moveMember).not.toHaveBeenCalled();
    expect(createUserMutate).not.toHaveBeenCalled();
  });

  it('retries only the account ID read and never substitutes the member ID or email', async () => {
    const accountId = '01a1b3ec-a610-76c1-b261-a32a67281d0c';
    vi.mocked(apiGet)
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce({ accountId });
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    expect(await screen.findByText('读取失败')).toBeTruthy();
    expect(screen.queryByText('user-1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(accountId)).toBeTruthy();
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it('copies the authoritative account id and ignores other identifiers in the payload', async () => {
    const accountId = '019a1234-5678-7000-8000-000000000001';
    vi.mocked(apiGet).mockResolvedValue({
      accountId,
      userId: 'user-1',
      email: 'user@example.com',
      tenantId: 'Tenant123456'
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    expect(await screen.findByText(accountId)).toBeTruthy();
    expect(screen.queryByText('user-1')).toBeNull();
    expect(screen.getAllByText('user@example.com')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(accountId));
    expect(writeText.mock.calls.map((call) => call[0])).toEqual([accountId]);
  });

  it('shows a retry in place when the account id is missing or is another identifier', async () => {
    vi.mocked(apiGet).mockResolvedValue({
      userId: 'user-1',
      email: 'user@example.com',
      accountId: 'user-1'
    });
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    expect(await screen.findByText('读取失败')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(screen.queryByText('user-1')).toBeNull();
    expect(screen.getAllByText('user@example.com')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('does not present a member id that was returned in the account id field', async () => {
    const memberId = '019a1234-5678-7000-8000-000000000099';
    vi.mocked(apiGet).mockResolvedValue({ accountId: memberId, email: 'member@example.com' });
    render(
      <AntdApp>
        <MemberAccountId userId={memberId} blockedIds={[memberId, 'member@example.com']} />
      </AntdApp>
    );
    expect(await screen.findByText('读取失败')).toBeTruthy();
    expect(screen.queryByText(memberId)).toBeNull();
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
  });

  it('assigns an active unassigned member to the selected team', async () => {
    member.teamId = null;
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    fireEvent.click(screen.getByRole('button', { name: '分配团队' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '分配团队' }));
    fireEvent.click(
      await screen.findByText('研发中心', { selector: '.ant-select-item-option-content' })
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '分配团队' }));
    await waitFor(() =>
      expect(moveMember).toHaveBeenCalledWith({ teamId: 'root', body: { userIds: ['user-1'] } })
    );
  });

  it('approves an invited member through the existing activation operation', async () => {
    member.status = 'invited';
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    fireEvent.click(screen.getByRole('button', { name: '批准加入' }));
    expect(restoreMember).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /确\s*认/ }));
    await waitFor(() => expect(restoreMember).toHaveBeenCalledWith('user-1'));
  });

  it('keeps unavailable credential actions out of member administration', async () => {
    render(
      <AntdApp>
        <MemoryRouter initialEntries={['/console/users?tid=Tenant123456']}>
          <UserManagementPage />
        </MemoryRouter>
      </AntdApp>
    );
    fireEvent.click(screen.getByText('测试用户'));
    expect(screen.getByText('密码由账号本人在账号设置中管理，管理端不重置密码。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '读取临时密码' })).toBeNull();
    expect(deliveryMutate).not.toHaveBeenCalled();
  });
});
