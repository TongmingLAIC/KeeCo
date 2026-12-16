import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
    loginEventsHook(...args);
    return {
      data: { data: [], pagination: { current: 1, pageSize: 20, total: 0 } },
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
});
