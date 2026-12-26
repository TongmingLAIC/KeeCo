import { useEffect, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { useMobileForm } from '../../shared/hooks/useMobileForm';

/**
 * Retired settings surfaces: inside the unified desktop workspace a
 * settings-family address lands on the tool panel's settings main tab (the
 * conversation stays mounted), never on a covering page. Compact viewports
 * and hosts without the main-tab system keep the standalone settings pages.
 */
export function SettingsPanelGate({ children }: { children: ReactNode }) {
  const location = useLocation();
  const compact = useMobileForm();
  const openSettings = useWorkspaceMainTabs()?.openSettings;
  const desktopWindow = useDesktopWindow();
  const address = location.pathname + location.search + location.hash;
  useEffect(() => {
    if (compact || !openSettings) return;
    openSettings(address);
    // The session window carries the main tabs; it comes forward, or the
    // session route mounts fresh when nothing is retained.
    desktopWindow?.activateApplication?.('session', '/session');
  }, [compact, openSettings, address, desktopWindow]);
  if (compact || !openSettings) return <>{children}</>;
  return null;
}
