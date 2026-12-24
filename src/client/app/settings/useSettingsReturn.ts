import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useLocation, useNavigate } from 'react-router-dom';
import { isSettingsManagedPath } from './settingsNavigation';

function outsideSettings({ pathname }: { pathname: string }) {
  return !isSettingsManagedPath(pathname) && pathname !== '/authorizations';
}

function settingsOrigin(value: unknown) {
  if (typeof value !== 'string' || !/^\/(?!\/)/.test(value) || /[\\\r\n\t]/.test(value)) return '/';
  const { pathname, search, hash } = new URL(value, 'https://keeco.invalid');
  if (pathname.startsWith('//') || !outsideSettings({ pathname })) return '/';
  return pathname + search + hash;
}

export function useSettingsReturn(beforeNavigate?: (() => boolean) | undefined) {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { previous, back, backTo } = useRouteReturn();
  const close = () => {
    if (beforeNavigate?.() === false) return;
    const fallback = settingsOrigin(state?.settingsReturnTo);
    if (!backTo(outsideSettings, fallback)) navigate(fallback, { replace: true });
  };
  const onBack = () => {
    if (beforeNavigate?.() === false || back()) return;
    navigate('/settings', { replace: true, state });
  };
  const label = interfaceCopy(previous && previous.pathname !== '/settings' ? '返回' : '返回设置');
  return { close, onBack, label };
}
