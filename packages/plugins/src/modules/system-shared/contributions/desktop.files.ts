import type { DesktopFiles } from '../../../composition/slots/desktop.files.js';
import {
  desktopFileProfile,
  desktopFileTools,
  isDesktopFileTool,
  localWorkspaceSession,
  toolActions
} from '../desktop-files.js';

const value: DesktopFiles = {
  profile: desktopFileProfile,
  action: (id) => (isDesktopFileTool(id) ? toolActions[id] : undefined),
  workspaceSession: localWorkspaceSession,
  tools: desktopFileTools
};
export default { order: 0, value };
