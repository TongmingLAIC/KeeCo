import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { desktopFileDeclaration, isDesktopFileTool, toolActions } from '../desktop-files.js';

export default {
  order: 0,
  value: {
    module: 'desktop-files',
    resolve(id) {
      if (!isDesktopFileTool(id)) return;
      return {
        permission: 'sessions.files.read',
        workspace: desktopFileDeclaration.resourcePermission,
        // Handing a file to another app is never a recoverable read.
        denyReadRecovery: toolActions[id] !== 'inspect'
      };
    }
  } satisfies ResourcePolicy
};
