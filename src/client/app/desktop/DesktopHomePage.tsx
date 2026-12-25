import { lazy } from 'react';
import { useLocation } from 'react-router-dom';
import { isDesktopHome } from '@keeco/shared/menu/homeDevice';
import DesktopHome from './DesktopHome';

const LegacySessionRedirect = lazy(() => import('../session/LegacySessionRedirect'));

export default function DesktopHomePage() {
  const location = useLocation();
  return isDesktopHome(location) ? <DesktopHome /> : <LegacySessionRedirect />;
}
