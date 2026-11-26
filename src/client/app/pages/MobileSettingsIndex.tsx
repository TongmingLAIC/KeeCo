import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementScopes } from '../../shared/auth/useManagementScopes';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ChevronRight } from 'lucide-react';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Link, useLocation } from 'react-router-dom';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { NameAvatar, Button } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { translatedSettingsGroups } from '../settings/settingsNavigation';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';
import './MobileSettingsIndex.css';

export function MobileSettingsIndex() {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const native = hasMobileNativeCarrier();
  const local = native || user?.kind === 'local-owner';
  const scroll = useRef<HTMLDivElement>(null);
  const scrollKey = `keeco.mobile.settings-scroll:${authSubjectId(user) ?? user?.id ?? 'guest'}`;
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    try {
      node.scrollTop = Number(sessionStorage.getItem(scrollKey)) || 0;
    } catch {
      /* Optional UI state. */
    }
    return () => {
      try {
        sessionStorage.setItem(scrollKey, String(node.scrollTop));
      } catch {
        /* Optional UI state. */
      }
    };
  }, [scrollKey]);
  const { scopes } = useManagementScopes(user);
  const groups = translatedSettingsGroups({ native, local, management: scopes.length > 0 }).map(
    (group) => ({
      title: group.label,
      rows: group.items.map((item) => ({
        label: item.label,
        href: item.href === '/settings' ? '/settings?section=general' : item.href,
        icon:
          'navigationIcon' in item ? (
            <NavigationIcon name={item.navigationIcon} size={20} />
          ) : (
            <item.Icon size={20} aria-hidden />
          )
      }))
    })
  );
  const location = useLocation();
  return (
    <div ref={scroll} className="mobile-settings-index">
      {!local && (
        <header className="mobile-settings-identity">
          {status === 'authenticated' ? (
            <Link to="/profile" state={location.state} aria-label={interfaceCopy('个人中心')}>
              <NameAvatar fullText={user?.name} size={72} />
              <strong>{user?.name || interfaceCopy('我的账号')}</strong>
            </Link>
          ) : status === 'loading' ? (
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy('正在读取…')}
            </StatusNotice>
          ) : (
            <Button htmlType="button" onClick={() => requestLogin('manual')}>
              <NameAvatar fallbackText="K" size={72} />
              <strong>{interfaceCopy('登录 KeeCo')}</strong>
            </Button>
          )}
        </header>
      )}
      {groups.map((group) => (
        <SettingsGroup key={group.title} {...group} />
      ))}
    </div>
  );
}

function SettingsGroup({
  title,
  rows
}: {
  title: string;
  rows: { label: string; href: string; icon: ReactNode }[];
}) {
  const location = useLocation();
  return (
    <section className="mobile-settings-group" aria-label={title}>
      <h2>{title}</h2>
      <div className="mobile-settings-card">
        {rows.map(({ href, label, icon }) => (
          <Link key={href} to={href} state={location.state}>
            {icon}
            <span>{label}</span>
            <ChevronRight size={17} aria-hidden />
          </Link>
        ))}
      </div>
    </section>
  );
}
