import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { App, Button, NameAvatar, Popover, Tooltip } from '@keeco/components/basic';
import {
  SidebarLink,
  SidebarMenuButton,
  SidebarRailButton,
  moveSidebarMenuFocus
} from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { useAppNotifications } from '@keeco/shared/hooks';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useManagementScopes } from '../../shared/auth/useManagementScopes';
import { useHostFeature } from '../../shared/host/useHostFeature';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { WorkspaceApplicationMenu } from './WorkspaceApplicationMenu';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import './WorkspaceAccountMenu.css';

export function WorkspaceAccountMenu({
  rail = false,
  beforeNavigate
}: {
  rail?: boolean;
  beforeNavigate?: () => boolean;
}) {
  const Trigger = rail ? SidebarRailButton : Button;
  const compact = useCompactViewport();
  useInterfaceLanguage();
  const { user, status, logout } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const { modal } = App.useApp();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const isCurrent = (path: string) =>
    location.pathname === path || location.pathname.startsWith(path + '/');
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const signedIn = status === 'authenticated';
  const localOwner = user?.kind === 'local-owner';
  const management = useManagementScopes(user);
  const hasConsole = management.scopes.some((scope) => Boolean(scope.tenantId));
  const hasPlatform = management.scopes.some((scope) => !scope.tenantId);
  const menuLabel = localOwner
    ? interfaceCopy(compact ? '设置' : '应用菜单')
    : interfaceCopy('账户菜单');
  const hasNotifications = useHostFeature('notifications');
  const notifications = useAppNotifications(
    { limit: 20 },
    { enabled: signedIn && hasNotifications, retry: false }
  );
  const unread = notifications.data?.data.some((item) => !item.readAt);
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(
      () => menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(),
      0
    );
    return () => window.clearTimeout(timer);
  }, [open]);
  const menuTrigger = (
    <Trigger
      ref={trigger}
      type="text"
      icon={
        localOwner && compact ? (
          <NavigationIcon name="settings" size={20} active={open} />
        ) : undefined
      }
      className="workspace-account-trigger"
      aria-label={unread ? `${menuLabel}，${interfaceCopy('未读')}` : menuLabel}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? id : undefined}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault();
          setOpen(true);
        }
      }}
    >
      {localOwner ? (
        compact ? (
          <span>{interfaceCopy('设置')}</span>
        ) : (
          <NavigationIcon name="menu" active={open} />
        )
      ) : (
        <NameAvatar fullText={user?.name} fallbackText="K" size={rail ? 24 : 32} />
      )}
      {unread && <span className="workspace-account-unread-dot" aria-hidden="true" />}
    </Trigger>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement={compact ? 'top' : 'rightBottom'}
      arrow={false}
      destroyOnHidden
      content={
        <div
          ref={menu}
          id={id}
          className="keeco-sidebar-popup-menu"
          role="menu"
          aria-label={menuLabel}
          onClickCapture={(event) => {
            const link = event.target instanceof Element ? event.target.closest('a') : null;
            if (
              link &&
              link.target !== '_blank' &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey &&
              beforeNavigate?.() === false
            ) {
              event.preventDefault();
              return;
            }
            if (link) setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              trigger.current?.focus();
            }
            moveSidebarMenuFocus(event);
          }}
        >
          {localOwner ? (
            <SidebarLink
              kind="menu"
              to="/profile/devices"
              role="menuitem"
              className="keeco-sidebar-menu-identity"
            >
              <NavigationIcon name="device" active={isCurrent('/profile/devices')} />
              <strong>{user.deviceName || interfaceCopy('本机设备')}</strong>
            </SidebarLink>
          ) : (
            <SidebarLink
              kind="menu"
              to="/profile"
              role="menuitem"
              className="keeco-sidebar-menu-identity"
            >
              <NameAvatar fullText={user?.name} fallbackText="K" size={36} />
              <strong>{user?.name || interfaceCopy('我的账号')}</strong>
            </SidebarLink>
          )}
          <SidebarLink
            kind="menu"
            to="/settings"
            state={{ settingsReturnTo: location.pathname + location.search + location.hash }}
            role="menuitem"
          >
            <NavigationIcon name="settings" active={isCurrent('/settings')} />
            <span>{interfaceCopy('设置')}</span>
          </SidebarLink>
          {hasConsole && (
            <SidebarLink kind="menu" to="/console" role="menuitem">
              <NavigationIcon name="console" active={isCurrent('/console')} />
              <span>{interfaceCopy('控制台')}</span>
            </SidebarLink>
          )}
          {hasPlatform && (
            <SidebarLink kind="menu" to="/platform" role="menuitem">
              <NavigationIcon name="platform" active={isCurrent('/platform')} />
              <span>{interfaceCopy('平台管理')}</span>
            </SidebarLink>
          )}
          {management.loading && (
            <SidebarMenuButton role="menuitem" loading disabled>
              {interfaceCopy('读取管理权限')}
            </SidebarMenuButton>
          )}
          {management.error && (
            <SidebarMenuButton role="menuitem" onClick={management.reload}>
              {interfaceCopy('重新读取管理权限')}
            </SidebarMenuButton>
          )}
          <SidebarLink kind="menu" to="/notifications" role="menuitem" data-control="notifications">
            <NavigationIcon name="notifications" active={isCurrent('/notifications')} />
            <span>{interfaceCopy('通知')}</span>
            {unread && (
              <span className="workspace-account-unread-label">{interfaceCopy('未读')}</span>
            )}
          </SidebarLink>
          {open && !hasMobileNativeCarrier() && <WorkspaceApplicationMenu />}
          <SidebarLink kind="menu" to="/docs/app/" target="_blank" rel="noreferrer" role="menuitem">
            <NavigationIcon name="help" />
            <span>{interfaceCopy('帮助')}</span>
          </SidebarLink>
          {!localOwner &&
            (signedIn ? (
              <SidebarMenuButton
                type="text"
                danger
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  modal.confirm({
                    title: interfaceCopy('退出登录'),
                    content: interfaceCopy('确定退出当前账号？'),
                    okText: interfaceCopy('退出登录'),
                    cancelText: interfaceCopy('取消'),
                    onOk: logout
                  });
                }}
              >
                <LogOut size={24} aria-hidden />
                <span>{interfaceCopy('退出登录')}</span>
              </SidebarMenuButton>
            ) : (
              <SidebarMenuButton
                type="text"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  requestLogin('manual');
                }}
              >
                <spectrumIcons.profile size={24} />
                <span>{interfaceCopy('登录 KeeCo')}</span>
              </SidebarMenuButton>
            ))}
        </div>
      }
    >
      {rail ? (
        <Tooltip {...workspaceRailTooltipProps} title={open ? undefined : menuLabel}>
          {menuTrigger}
        </Tooltip>
      ) : (
        menuTrigger
      )}
    </Popover>
  );
}
