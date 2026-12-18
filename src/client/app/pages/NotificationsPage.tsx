import { StateIcon } from '@keeco/components/basic/StatusNotice';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { withHostFeature } from '@keeco/components/advanced/HostFeatureBoundary';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { Alert, Button, ContentState, ListItemButton, Modal } from '@keeco/components/basic';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { ArrowRight, Clock3 } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AppNotificationReadReceipt, AppNotificationView } from '@keeco/shared/api';
import { useAppNotifications, useMarkAppNotificationRead } from '@keeco/shared/hooks';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import './NotificationsPage.css';

const levelLabels = {
  info: '信息',
  success: '成功',
  warning: '警告',
  error: '错误'
} satisfies Record<AppNotificationView['level'], string>;

function subscribeToVisibility(change: () => void) {
  document.addEventListener('visibilitychange', change);
  return () => document.removeEventListener('visibilitychange', change);
}

function documentIsVisible() {
  return document.visibilityState === 'visible';
}

function NotificationsPage() {
  useInterfaceLanguage();
  const host = useDesktopWindow();
  const visible = useSyncExternalStore(subscribeToVisibility, documentIsVisible, () => false);
  const settingsLayout = useSettingsLayout();
  const signedIn = useSignedIn();
  const [params] = useSearchParams(),
    connectionId = params.get('todoConnectionId') ?? undefined;
  const notifications = useAppNotifications(
    { limit: 20, ...(connectionId ? { connectionId } : {}) },
    { enabled: signedIn, retry: false }
  );
  const { mutateAsync: markRead } = useMarkAppNotificationRead(
    { networkMode: 'always' },
    connectionId
  );
  const items = notifications.data?.data ?? [];

  return (
    <main
      className="app-notifications-page"
      data-control="notifications"
      aria-label={interfaceCopy('通知中心')}
    >
      {((!host?.embedded && !settingsLayout) || connectionId) && (
        <WindowToolbar as="header" className="app-notifications-header">
          <div>
            {!host?.embedded && !settingsLayout && (
              <h1>{connectionId ? '账号待办通知' : interfaceCopy('通知中心')}</h1>
            )}
          </div>
          {connectionId && (
            <Link to={'/?homeView=todos&todoConnectionId=' + encodeURIComponent(connectionId)}>
              返回待办
            </Link>
          )}
        </WindowToolbar>
      )}
      <NotificationList
        signedIn={signedIn}
        items={items}
        unreadCount={notifications.data?.unreadCount ?? 0}
        loading={notifications.isLoading || notifications.isFetching}
        error={Boolean(notifications.error)}
        onRetry={() => void notifications.refetch()}
        connectionId={connectionId}
        canMarkRead={visible && host?.foreground !== false}
        onMarkRead={markRead}
      />
    </main>
  );
}

function NotificationList({
  signedIn,
  items,
  unreadCount,
  loading,
  error,
  onRetry,
  connectionId,
  canMarkRead,
  onMarkRead
}: {
  signedIn: boolean;
  items: AppNotificationView[];
  unreadCount: number;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  connectionId?: string;
  canMarkRead: boolean;
  onMarkRead: (id: string) => Promise<AppNotificationReadReceipt>;
}) {
  if (!signedIn) return <GuestAccessEmpty description={interfaceCopy('登录后查看通知')} />;
  if (loading && items.length === 0)
    return <ContentState layout="fill" busy title={interfaceCopy('正在加载通知')} />;
  if (error && items.length === 0)
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('通知加载失败')}
        actions={
          <Button type="primary" onClick={onRetry}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  if (items.length === 0)
    return (
      <ContentState
        layout="fill"
        title={interfaceCopy('暂无通知')}
        description={interfaceCopy('任务进展和需要你处理的消息会显示在这里。')}
      />
    );
  return (
    <div className="app-notifications-results" aria-busy={loading}>
      {unreadCount > 0 && (
        <p className="app-notifications-unread-summary" role="status">
          {interfaceCopy('共 {{v0}} 条未读', { v0: String(unreadCount) })}
        </p>
      )}
      {error ? (
        <Alert
          type="error"
          title={interfaceCopy('通知加载失败')}
          action={
            <Button onClick={onRetry} loading={loading}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : null}
      <ul className="app-notifications-list" role="list">
        {items.map((item) => (
          <NotificationCard
            key={item.id}
            item={item}
            route={item.actionLabel ? notificationRoute(item.actionRoute, connectionId) : undefined}
            canMarkRead={canMarkRead}
            onMarkRead={onMarkRead}
          />
        ))}
      </ul>
    </div>
  );
}

function NotificationCard({
  item,
  route,
  canMarkRead,
  onMarkRead
}: {
  item: AppNotificationView;
  route?: string;
  canMarkRead: boolean;
  onMarkRead: (id: string) => Promise<AppNotificationReadReceipt>;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const requested = useRef(false);
  const [open, setOpen] = useState(false);
  const [readSaved, setReadSaved] = useState(false);
  const read = Boolean(item.readAt) || readSaved;
  const id = item.id;
  const createdAt = item.createdAt ? new Date(item.createdAt) : undefined;

  useEffect(() => {
    const title = titleRef.current;
    if (!title || !canMarkRead || read || typeof IntersectionObserver === 'undefined') return;

    // A long notification may span several screens when its title is already visible.
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (
          !entry?.isIntersecting ||
          entry.intersectionRatio < 1 ||
          !documentIsVisible() ||
          requested.current
        )
          return;

        requested.current = true;
        void onMarkRead(id).then(
          (receipt) => {
            if (receipt.readAt) setReadSaved(true);
            else requested.current = false;
          },
          () => {
            requested.current = false;
          }
        );
      },
      { threshold: 1 }
    );
    const recheckAfterReconnect = () => {
      if (requested.current) return;
      observer.unobserve(title);
      observer.observe(title);
    };
    observer.observe(title);
    window.addEventListener('online', recheckAfterReconnect);
    return () => {
      observer.disconnect();
      window.removeEventListener('online', recheckAfterReconnect);
    };
  }, [canMarkRead, id, onMarkRead, read]);

  return (
    <li className="app-notification-card" data-level={item.level} data-read={read}>
      <div className="app-notification-card-content">
        <span
          className="app-notification-card-icon"
          role="img"
          aria-label={interfaceCopy(levelLabels[item.level] ?? '信息')}
        >
          <StateIcon tone={item.level} size={20} />
        </span>
        <div className="app-notification-card-message">
          <div className="app-notification-card-heading">
            <h2 ref={titleRef} className="app-notification-card-title">
              <ListItemButton variant="row" aria-haspopup="dialog" onClick={() => setOpen(true)}>
                <strong>{item.title}</strong>
              </ListItemButton>
            </h2>
            {!read && <span className="app-notification-card-unread">{interfaceCopy('未读')}</span>}
          </div>
          {item.body && <p className="app-notification-card-body">{item.body}</p>}
        </div>
      </div>
      <div className="app-notification-card-meta">
        <div className="app-notification-card-time">
          <Clock3 size={14} aria-hidden="true" />
          {createdAt && Number.isFinite(createdAt.getTime()) ? (
            <time
              title={createdAt.toLocaleString(interfaceLocale())}
              dateTime={createdAt.toISOString()}
            >
              {formatShortDateTime(createdAt)}
            </time>
          ) : (
            <span>{interfaceCopy('暂无记录')}</span>
          )}
        </div>
        {route && (
          <Link className="app-notification-card-link" to={route}>
            {item.actionLabel}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        )}
      </div>
      {open && (
        <Modal
          open
          title={interfaceCopy('通知详情')}
          onCancel={() => setOpen(false)}
          footer={
            <Button type="primary" onClick={() => setOpen(false)}>
              {interfaceCopy('返回通知')}
            </Button>
          }
        >
          <article className="app-notification-detail">
            <strong>{item.title}</strong>
            <span>
              <StateIcon tone={item.level} size={16} />
              {interfaceCopy(levelLabels[item.level] ?? '信息')}
              {createdAt && Number.isFinite(createdAt.getTime()) && (
                <time dateTime={createdAt.toISOString()}>
                  {createdAt.toLocaleString(interfaceLocale())}
                </time>
              )}
            </span>
            {item.body && <p className="app-notification-card-body">{item.body}</p>}
            {route && (
              <Link className="app-notification-card-link" to={route}>
                {item.actionLabel}
                <ArrowRight size={16} aria-hidden />
              </Link>
            )}
          </article>
        </Modal>
      )}
    </li>
  );
}

function notificationRoute(route: string, connectionId?: string): string | undefined {
  if (
    !route.startsWith('/') ||
    route.startsWith('//') ||
    route.includes('\\') ||
    [...route].some((character) => character.charCodeAt(0) <= 32)
  )
    return;
  const target = new URL(route, window.location.origin);
  if (connectionId) {
    if (target.pathname !== '/' || target.searchParams.get('homeView') !== 'todos') return;
    target.searchParams.set('todoConnectionId', connectionId);
  } else if (/^\/automations\/[^/]+$/.test(target.pathname)) {
    target.searchParams.set('returnTo', '/notifications');
  } else {
    return route;
  }
  return target.pathname + target.search + target.hash;
}

function formatShortDateTime(date: Date): string {
  const today = new Date();
  if (date.toDateString() === today.toDateString())
    return date.toLocaleTimeString(interfaceLocale(), { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return interfaceCopy('昨天');
  return date.toLocaleDateString(interfaceLocale(), {
    ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
    month: '2-digit',
    day: '2-digit'
  });
}

export default withHostFeature(NotificationsPage, 'notifications');
