import { App as AntdApp } from 'antd';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collaborationsApi } from '@keeco/plugins/sessions/client/api/endpoints';
import NotificationsPage from './NotificationsPage';

const sharedMock = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useAppNotifications: vi.fn(),
  useMarkAppNotificationRead: vi.fn()
}));

vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return { ...actual, useAuth: sharedMock.useAuth };
});

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useAppNotifications: sharedMock.useAppNotifications,
    useMarkAppNotificationRead: sharedMock.useMarkAppNotificationRead
  };
});

const intersections = new Map<Element, (ratio: number) => void>();
const readReceipt = (id: string) => ({
  id,
  readAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z'
});

function showTitle(title: string, ratio = 1) {
  const heading = screen.getByRole('heading', { name: title, level: 2 });
  const change = intersections.get(heading);
  if (!change) throw new Error('Notification heading is not being observed');
  act(() => change(ratio));
}

describe('NotificationsPage', () => {
  // Unmount before the jsdom environment tears down: Antd schedules async
  // render work that otherwise fires after teardown ("window is not defined").
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    intersections.clear();
  });

  beforeEach(() => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly targets = new Set<Element>();

        constructor(private readonly callback: IntersectionObserverCallback) {}

        observe(target: Element) {
          this.targets.add(target);
          intersections.set(target, (ratio) =>
            this.callback(
              [
                {
                  target,
                  isIntersecting: ratio > 0,
                  intersectionRatio: ratio
                } as IntersectionObserverEntry
              ],
              this as unknown as IntersectionObserver
            )
          );
        }

        unobserve(target: Element) {
          this.targets.delete(target);
          intersections.delete(target);
        }

        disconnect() {
          for (const target of this.targets) this.unobserve(target);
        }
      }
    );
    sharedMock.useAuth.mockReturnValue({ status: 'authenticated' });
    sharedMock.useMarkAppNotificationRead.mockReturnValue({
      mutateAsync: vi.fn(async (id: string) => readReceipt(id))
    });
    sharedMock.useAppNotifications.mockReturnValue({
      data: {
        data: [
          {
            id: 'notification-1',
            tenantId: 'tenant-a',
            userId: 'user-a',
            title: '协作已完成',
            body: '采购分析报告已生成。',
            level: 'success',
            actionLabel: '',
            actionRoute: '',
            readAt: null,
            createdAt: '2026-08-23T10:00:00.000Z',
            updatedAt: '2026-08-23T10:00:00.000Z'
          }
        ],
        unreadCount: 1
      },
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn()
    });
  });

  it('renders recent notifications on the standalone user page', () => {
    render(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );

    expect(screen.getByRole('main', { name: '通知中心' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '通知中心' })).toBeTruthy();
    expect(screen.getByRole('listitem')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '协作已完成', level: 2 })).toBeTruthy();
    expect(screen.getByText('采购分析报告已生成。')).toBeTruthy();
    expect(screen.getByText('未读')).toBeTruthy();
    expect(screen.getByText('共 1 条未读')).toBeTruthy();
    expect(screen.queryByText('标记已读')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '协作已完成' }));
    expect(screen.getByRole('dialog', { name: '通知详情' }).textContent).toContain(
      '采购分析报告已生成。'
    );
    fireEvent.click(screen.getByRole('button', { name: '返回通知' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('includes the notification return destination on a task link', () => {
    Object.assign(sharedMock.useAppNotifications().data.data[0], {
      actionLabel: '查看任务',
      actionRoute: '/automations/task-1?runId=run-1'
    });
    render(
      <MemoryRouter initialEntries={['/notifications']}>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: '查看任务' }).getAttribute('href')).toBe(
      '/automations/task-1?runId=run-1&returnTo=%2Fnotifications'
    );
  });

  it('opens an invite through its link and skips the legacy join', async () => {
    const { mutateAsync: markRead } = sharedMock.useMarkAppNotificationRead();
    sharedMock.useAppNotifications.mockReturnValue({
      data: {
        data: [
          {
            id: 'invite-1',
            tenantId: 'tenant-a',
            userId: 'user-a',
            title: '协作邀请',
            body: '你被邀请加入协作「周会」。',
            level: 'info',
            actionLabel: '加入',
            actionRoute: '/?cid=collaboration-1',
            readAt: null,
            createdAt: '2026-08-29T10:00:00.000Z',
            updatedAt: '2026-08-29T10:00:00.000Z'
          }
        ],
        unreadCount: 1
      },
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn()
    });
    // The retired aggregate's join never minted a membership — the action must
    // go nowhere near it. Membership state lives in the session roster the
    // route lands on.
    const join = vi.spyOn(collaborationsApi, 'joinCollaborator').mockResolvedValue({} as never);

    render(
      <MemoryRouter initialEntries={['/notifications']}>
        <AntdApp>
          <Routes>
            <Route path="/notifications" element={<NotificationsPage />} />
            <Route path="/*" element={<div>landing</div>} />
          </Routes>
        </AntdApp>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('link', { name: '加入' }));
    await waitFor(() => expect(screen.getByText('landing')).toBeTruthy());
    expect(markRead).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
  });
  it('keeps loaded notifications visible during refresh and offers retry on failure', () => {
    const state = sharedMock.useAppNotifications();
    state.isFetching = true;
    const view = render(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );
    expect(screen.getByText('采购分析报告已生成。')).toBeTruthy();
    state.isFetching = false;
    state.error = new Error('offline');
    view.rerender(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );
    expect(screen.getByText('采购分析报告已生成。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(state.refetch).toHaveBeenCalledOnce();
  });

  it('rechecks visible unread notifications after reconnect and deduplicates in-flight writes', async () => {
    let reject!: (error: Error) => void;
    const markRead = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          })
      )
      .mockResolvedValue(readReceipt('notification-1'));
    sharedMock.useMarkAppNotificationRead.mockReturnValue({ mutateAsync: markRead });
    render(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );
    showTitle('协作已完成');
    showTitle('协作已完成');
    expect(markRead).toHaveBeenCalledOnce();
    await act(async () => reject(new Error('offline')));
    expect(screen.getByText('未读')).toBeTruthy();
    const heading = screen.getByRole('heading', { name: '协作已完成', level: 2 });
    const previous = intersections.get(heading);
    fireEvent(window, new Event('online'));
    expect(intersections.get(heading)).not.toBe(previous);
    showTitle('协作已完成');
    await waitFor(() => expect(screen.queryByText('未读')).toBeNull());
    expect(markRead).toHaveBeenCalledTimes(2);
  });
  it('updates only visible notifications and leaves offscreen content unread', async () => {
    const { mutateAsync: markRead } = sharedMock.useMarkAppNotificationRead();
    const items = sharedMock.useAppNotifications().data.data;
    items.push({ ...items[0], id: 'notification-2', title: '另一条通知' });
    render(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );
    expect(markRead).not.toHaveBeenCalled();
    showTitle('协作已完成', 0.5);
    showTitle('另一条通知', 0);
    expect(markRead).not.toHaveBeenCalled();

    showTitle('协作已完成');
    await waitFor(() => expect(screen.getAllByText('未读')).toHaveLength(1));
    expect(markRead).toHaveBeenCalledOnce();
    expect(markRead).toHaveBeenCalledWith('notification-1');
    expect(screen.getByRole('heading', { name: '协作已完成', level: 2 })).toBeTruthy();

    showTitle('另一条通知');
    await waitFor(() => expect(screen.queryByText('未读')).toBeNull());
    expect(markRead).toHaveBeenLastCalledWith('notification-2');
  });

  it('waits for a hidden document to become visible before observing notifications', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { mutateAsync: markRead } = sharedMock.useMarkAppNotificationRead();
    render(
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    );
    expect(intersections.size).toBe(0);
    expect(markRead).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    showTitle('协作已完成');
    await waitFor(() => expect(screen.queryByText('未读')).toBeNull());
  });
  it.each(['https://example.com', '//example.com', '/\\example.com', 'javascript:alert(1)'])(
    'does not offer unsafe action route %s',
    (actionRoute) => {
      Object.assign(sharedMock.useAppNotifications().data.data[0], {
        actionLabel: '打开',
        actionRoute
      });
      render(
        <MemoryRouter>
          <AntdApp>
            <NotificationsPage />
          </AntdApp>
        </MemoryRouter>
      );
      expect(screen.queryByRole('link', { name: '打开' })).toBeNull();
      expect(screen.getByRole('heading', { name: '协作已完成', level: 2 })).toBeTruthy();
    }
  );
});
