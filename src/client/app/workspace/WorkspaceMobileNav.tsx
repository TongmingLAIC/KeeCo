import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Button } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { MouseEvent } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { X } from 'lucide-react';
import { sessionReturnPath } from '../session/sessionReturnPath';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { useSharedSessionLayout } from '../session/SessionLayout';
import { hasMobileNativeCarrier } from '@keeco/shared/api/mobileNativeTransport';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { workspaceNavEntries } from './workspaceNavEntries';
import { materialsPanelHref } from './materialsPanel';

/** Navigation shares the workspace's retained routes; SessionLayout owns the push motion. */
export function WorkspaceMobileNav({
  surfaces,
  activateApplication
}: {
  surfaces: { id: string; location: Location }[];
  activateApplication: (id: string, fallback: string) => void;
}) {
  useInterfaceLanguage();
  const history = useSharedSessionLayout();
  const location = useLocation();
  const navigate = useNavigate();
  const { status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const guardLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!(history?.beforeNavigate?.() ?? true)) event.preventDefault();
  };
  const entries = workspaceNavEntries;
  // The 资料 entry opens the session window's materials main tab directly
  // instead of the retired /files surface's redirect hop.
  const entryDestination = (key: string, href: string) =>
    key === 'resources' ? materialsPanelHref(href, '') : href;
  const returnTo = sessionReturnPath(location.state?.sessionReturnTo);
  const device = /^\/session\//.test(location.pathname)
    ? new URLSearchParams(location.search).get('device')
    : null;
  const home =
    returnTo?.startsWith('/?') || returnTo === '/'
      ? returnTo
      : device
        ? `/?homeDevice=${encodeURIComponent(device)}`
        : '/';
  return (
    <div className="mobile-menu-content">
      <header className="mobile-menu-heading">
        <Link to={home} onClick={guardLink} aria-label={interfaceCopy('返回首页')}>
          <strong>KeeCo</strong>
        </Link>
        <Button
          htmlType="button"
          aria-label={interfaceCopy('收起导航')}
          aria-expanded={history?.historyOpen}
          onClick={history?.toggleHistory}
        >
          <X size={22} aria-hidden />
        </Button>
      </header>
      <div className="mobile-menu-scroll">
        <nav className="mobile-menu-links" aria-label={interfaceCopy('应用')}>
          {entries.map(({ key, label, href, icon, matches }) => {
            const active = matches(location.pathname, location.search);
            return (
              <Link
                key={key}
                to={href}
                aria-current={active ? 'page' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  if (!(history?.beforeNavigate?.() ?? true)) return;
                  const destination = entryDestination(key, href);
                  const retained = [...surfaces]
                    .reverse()
                    .find((item) => matches(item.location.pathname, item.location.search));
                  if (retained) activateApplication(retained.id, destination);
                  else navigate(destination);
                }}
              >
                <NavigationIcon name={icon} active={active} />
                <span>{label}</span>
              </Link>
            );
          })}
        </nav>
        {history?.mobileSidebarHistory && (
          <nav className="sess-history sess-history-sheet" aria-label={interfaceCopy('会话历史')}>
            {history.mobileSidebarHistory}
          </nav>
        )}
      </div>
      <footer className="mobile-menu-footer">
        {status === 'authenticated' && !hasMobileNativeCarrier() ? (
          <WorkspaceAccountMenu beforeNavigate={history?.beforeNavigate} />
        ) : status === 'authenticated' ? (
          <Link
            to="/settings"
            state={{ settingsReturnTo: location.pathname + location.search }}
            onClick={guardLink}
            aria-label={interfaceCopy('设置')}
          >
            <NavigationIcon name="settings" size={20} />
            <span>{interfaceCopy('设置')}</span>
          </Link>
        ) : (
          <Button
            htmlType="button"
            onClick={() => {
              history?.toggleHistory();
              requestLogin('manual');
            }}
          >
            {interfaceCopy('登录')}
          </Button>
        )}
      </footer>
    </div>
  );
}
