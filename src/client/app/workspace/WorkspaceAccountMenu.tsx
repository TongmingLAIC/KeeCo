import { settingsEntryState } from '../settings/settingsNavigation';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Bell, CircleHelp, LogOut, Monitor, Settings } from 'lucide-react';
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
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import type { ApplicationDownloads } from '../../shared/host/useApplicationDownloads';
import { ApplicationDownloadDialog, WorkspaceApplicationMenu } from './WorkspaceApplicationMenu';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import './WorkspaceAccountMenu.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { useClientUpdateAvailable } from '../components/ClientUpdates';

export function WorkspaceAccountMenu({
  rail = false,
  settingsTrigger = false,
  beforeNavigate
}: {
  rail?: boolean;
  settingsTrigger?: boolean;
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
  const [downloads, setDownloads] = useState<ApplicationDownloads | null>(null);
  const isCurrent = (path: string) =>
    location.pathname === path || location.pathname.startsWith(path + '/');
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const signedIn = status === 'authenticated';
  const localOwner = isLocalOwner(user);
  const menuLabel = interfaceCopy('应用菜单');
  const hasNotifications = useHostFeature('notifications');
  const notifications = useAppNotifications(
    { limit: 20 },
    { enabled: signedIn && hasNotifications, retry: false }
  );
  const unread = notifications.data?.data.some((item) => !item.readAt);
  const update = useClientUpdateAvailable();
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
      inline={compact && !rail}
      className="workspace-account-trigger"
      aria-label={unread ? `${menuLabel}，${interfaceCopy('未读')}` : menuLabel}
      aria-description={update ? interfaceCopy('有新版本') : undefined}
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
      {settingsTrigger ? (
        <Settings size={20} strokeWidth={1.8} aria-hidden />
      ) : (
        <NavigationIcon name="menu" active={open} />
      )}
      {compact && !settingsTrigger && <span>{menuLabel}</span>}
      {(unread || update) && (
        <span
          className="workspace-account-unread-dot"
          data-update={update || undefined}
          aria-hidden="true"
        />
      )}
    </Trigger>
  );

  const accountMenu = (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement={compact ? 'top' : 'rightBottom'}
      align={compact ? {} : { offset: [10, -1] }}
      classNames={{ container: 'workspace-account-surface' }}
      arrow={false}
      fresh
      destroyOnHidden
      content={
        <div
          ref={menu}
          id={id}
          className="keeco-sidebar-popup-menu keeco-sidebar-popup-menu--highlight workspace-account-menu"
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
              aria-current={isCurrent('/profile/devices') ? 'page' : undefined}
              role="menuitem"
              className="keeco-sidebar-menu-identity"
            >
              {compact ? (
                <NavigationIcon name="device" active={isCurrent('/profile/devices')} />
              ) : (
                <Monitor size={18} aria-hidden />
              )}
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
            aria-current={isCurrent('/settings') ? 'page' : undefined}
            state={settingsEntryState(location)}
            role="menuitem"
          >
            {compact ? (
              <NavigationIcon name="settings" active={isCurrent('/settings')} />
            ) : (
              <Settings size={18} aria-hidden />
            )}
            <span>{interfaceCopy('设置')}</span>
            {update && (
              <span className="workspace-account-update">{interfaceCopy('有新版本')}</span>
            )}
          </SidebarLink>
          <SidebarLink
            kind="menu"
            to="/notifications"
            aria-current={isCurrent('/notifications') ? 'page' : undefined}
            role="menuitem"
            data-control="notifications"
          >
            {compact ? (
              <NavigationIcon name="notifications" active={isCurrent('/notifications')} />
            ) : (
              <Bell size={18} aria-hidden />
            )}
            <span>{interfaceCopy('通知')}</span>
            {unread && (
              <span className="workspace-account-unread-label">{interfaceCopy('未读')}</span>
            )}
          </SidebarLink>
          {open && hostCapability('applicationDownloads') && (
            <WorkspaceApplicationMenu
              onShow={(catalog) => {
                setOpen(false);
                setDownloads(catalog);
              }}
            />
          )}
          <SidebarLink kind="menu" to="/docs/app/" reloadDocument role="menuitem">
            {compact ? <NavigationIcon name="help" /> : <CircleHelp size={18} aria-hidden />}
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
      {downloads && (
        <ApplicationDownloadDialog
          catalog={downloads}
          onClose={() => {
            setDownloads(null);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}
