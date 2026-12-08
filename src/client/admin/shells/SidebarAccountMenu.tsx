import { Modal, NameAvatar, Popover } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  SidebarLink,
  SidebarMenuButton,
  SidebarRailButton,
  moveSidebarMenuFocus,
  sidebarMenuItems
} from '@keeco/components/advanced/SidebarNavigation';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Building2, ChevronsUpDown, LogOut } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { UNIFIED_LOGIN_PATH, type AuthUser } from '@keeco/shared/auth';
import { ManagementToolbarContext } from '../../shared/auth/ManagementScopeContext';
import { isLocalOwner } from '@keeco/shared/auth/subject';

export interface SidebarAccountMenuProps {
  user: AuthUser | null;
  onLogout: () => void;
}

export function SidebarAccountMenu({
  user,
  onLogout,
  docsHref,
  compact,
  showScope
}: SidebarAccountMenuProps & { docsHref: string; compact: boolean; showScope: boolean }) {
  useInterfaceLanguage();
  const { t } = useTranslation();
  const { pathname, search } = useLocation();
  const toolbar = useContext(ManagementToolbarContext);
  const [open, setOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const menuLabel = interfaceCopy('应用菜单');
  const localOwner = isLocalOwner(user);
  const userName =
    (localOwner ? user.deviceName : user?.name?.trim() || user?.email) ||
    t('settings.common.profile');
  const accountDetail = showScope && toolbar?.name ? toolbar.name : localOwner ? '' : user?.email;
  const accountLabel = localOwner ? interfaceCopy('我的设备') : interfaceCopy('账号设置');
  useEffect(() => setOpen(false), [pathname, search]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      if (menu.current) sidebarMenuItems(menu.current)[0]?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  function closeMenu() {
    setOpen(false);
    trigger.current?.focus();
  }

  const handleLogout = () => {
    setLogoutConfirmOpen(false);
    onLogout();
    window.location.replace(UNIFIED_LOGIN_PATH);
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        trigger="click"
        arrow={false}
        destroyOnHidden
        placement={compact ? 'top' : 'rightBottom'}
        content={
          <div
            ref={menu}
            id={id}
            className="keeco-sidebar-popup-menu"
            role="menu"
            aria-label={menuLabel}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeMenu();
              } else {
                moveSidebarMenuFocus(event);
              }
            }}
          >
            <SidebarLink
              kind="menu"
              to={localOwner ? '/profile/devices' : '/profile'}
              target="_blank"
              rel="noopener noreferrer"
              role="menuitem"
              aria-label={accountLabel}
              title={accountLabel + ' · ' + userName}
              className="keeco-sidebar-menu-identity"
              onClick={closeMenu}
            >
              {localOwner ? (
                <NavigationIcon name="device" />
              ) : (
                <NameAvatar fullText={userName} size={36} aria-hidden />
              )}
              <strong>{userName}</strong>
            </SidebarLink>
            <SidebarLink kind="menu" to="/" role="menuitem" onClick={closeMenu}>
              <NavigationIcon name="home" />
              <span>{t('settings.common.backToApp')}</span>
            </SidebarLink>
            {showScope && toolbar && (
              <>
                <SidebarMenuButton
                  role="menuitem"
                  disabled={toolbar.busy}
                  loading={toolbar.busy}
                  title={toolbar.name}
                  onClick={() => void toolbar.leave()}
                >
                  <Building2 size={24} aria-hidden />
                  <span className="console-menu-scope">
                    <span>{interfaceCopy('更换管理企业')}</span>
                    <small>{toolbar.name}</small>
                  </span>
                </SidebarMenuButton>
                {toolbar.error && (
                  <StatusNotice as="div" tone="error" role="alert">
                    {toolbar.error}
                  </StatusNotice>
                )}
              </>
            )}
            <SidebarLink
              kind="menu"
              to={docsHref}
              target="_blank"
              rel="noopener noreferrer"
              role="menuitem"
              onClick={closeMenu}
            >
              <NavigationIcon name="help" />
              <span>{interfaceCopy('帮助文档')}</span>
            </SidebarLink>
            {!localOwner && (
              <SidebarMenuButton
                danger
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  setLogoutConfirmOpen(true);
                }}
              >
                <LogOut size={24} aria-hidden />
                <span>{t('auth.logout')}</span>
              </SidebarMenuButton>
            )}
          </div>
        }
      >
        <SidebarRailButton
          ref={trigger}
          htmlType="button"
          className="console-app-menu-trigger"
          aria-label={menuLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          title={menuLabel}
          onKeyDown={(event) => {
            if (open && event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeMenu();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          {localOwner ? (
            <NavigationIcon name="device" active={open} />
          ) : (
            <NameAvatar fullText={userName} size={28} aria-hidden />
          )}
          <span className="console-app-menu-label">
            <strong>{userName}</strong>
            {accountDetail && accountDetail !== userName && <small>{accountDetail}</small>}
          </span>
          <ChevronsUpDown size={14} aria-hidden className="console-app-menu-chevron" />
        </SidebarRailButton>
      </Popover>

      <Modal
        title={t('auth.logout')}
        open={logoutConfirmOpen}
        okText={t('auth.logoutOk')}
        okType="danger"
        cancelText={t('auth.logoutCancel')}
        onOk={handleLogout}
        onCancel={() => setLogoutConfirmOpen(false)}
      >
        {t('auth.logoutConfirm')}
      </Modal>
    </>
  );
}
