import { ProjectFileLauncherProvider } from '../navigation/projectFileLauncher';
import { SidebarProjects } from '../navigation/ProjectNavigation';
import { MobileSessionSwitcher, MobileDeviceDirectory } from '../navigation/MobileSessionSwitcher';
import { useHistory } from '../navigation/useHistory';
import { useMobileSwitchHistory } from '../navigation/useMobileSwitchHistory';
import { SessionProjectMenu, MobileSessionActions } from '../pages/SessionProjectMenu';

const value = {
  Provider: ProjectFileLauncherProvider,
  Sidebar: SidebarProjects,
  Switcher: MobileSessionSwitcher,
  DeviceDirectory: MobileDeviceDirectory,
  Menu: SessionProjectMenu,
  MobileActions: MobileSessionActions,
  useHistory,
  useMobileSwitchHistory,
  subscribeChanges(changed: () => void) {
    window.addEventListener('keeco-projects-changed', changed);
    return () => window.removeEventListener('keeco-projects-changed', changed);
  }
};

export default { value };
