import { createContext, useContext } from 'react';
import type { SessionNavigationContext } from './useHistory';

const ProjectFiles = createContext<SessionNavigationContext>({});
export const ProjectFileLauncherProvider = ProjectFiles.Provider;
export const useProjectFileLauncher = () => useContext(ProjectFiles).openProjectFiles;
export const useProjectFileRegistration = () => useContext(ProjectFiles).setProjectFilesOpener;
