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
import { useHostFeature } from '../../shared/host/useHostFeature';
import { useWorkspaceManagementEntry } from './useWorkspaceManagementEntry';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { WorkspaceApplicationMenu } from './WorkspaceApplicationMenu';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import './WorkspaceAccountMenu.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { isLocalOwner } from '@keeco/shared/auth/subject';

export function WorkspaceAccountMenu({
  rail = false,
  beforeNavigate
}: {
  rail?: boolean;
  beforeNavigate?: () => boolean;
}) {
  const Trigger = rail ? SidebarRailButton : Button;
  const compact = useMobileForm();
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
  const localOwner = isLocalOwner(user);
  const management = useWorkspaceManagementEntry(user, trigger);
  const hasConsole = management.scopes.some((scope) => Boolean(scope.tenantId));
  const hasPlatform = management.scopes.some((scope) => !scope.tenantId);
  const menuLabel = interfaceCopy('应用菜单');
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
      <NavigationIcon name="menu" active={open} />
      {compact && <span>{menuLabel}</span>}
      {unread && <span className="workspace-account-unread-dot" aria-hidden="true" />}
    </Trigger>
  );

  const accountMenu = (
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
            <SidebarLink kind="menu" to="/console" onClick={management.open} role="menuitem">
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
          {open && hostCapability('applicationDownloads') && <WorkspaceApplicationMenu />}
          <SidebarLink kind="menu" to="/docs/app/" reloadDocument role="menuitem">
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
  return (
    <>
      {accountMenu}
      {management.prompt}
    </>
  );
}
