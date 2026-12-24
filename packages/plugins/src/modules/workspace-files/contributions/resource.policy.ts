import { currentCapabilityId } from '@keeco/contracts';
import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import {
  isDesktopFileTool,
  desktopFileToolIds,
  localFileDefinition,
  projectFileDeclaration,
  workspaceFileDeclaration
} from '../index.js';

export default {
  order: 0,
  value: {
    module: 'workspace-files',
    workspaceSources: {
      readPermission: localFileDefinition.resourcePermission,
      initial: [
        'workspace.files.list',
        'workspace.files.glob',
        'workspace.files.search',
        'workspace.files.read'
      ],
      local: [localFileDefinition.id, ...desktopFileToolIds]
    },
    operations: {
      writeWorkspaceFile: 'workspace.files.write',
      editWorkspaceFile: 'workspace.files.edit'
    } as const,
    web(id) {
      if (id === localFileDefinition.id || isDesktopFileTool(id)) return;
      const workspace = workspaceFileDeclaration(id);
      const file = workspace ?? projectFileDeclaration(id);
      // Web supports only reads and the fenced single-file write.
      const write = currentCapabilityId(id) === 'workspace.files.write';
      if (!file || (file.resourcePermission !== 'projects.files.read' && !write)) return;
      return {
        schema: file.schema,
        sessionRequired: true,
        requiresHarness: write,
        domains: [workspace ? 'projects' : 'sessions']
      };
    },
    resolve(id) {
      const workspace = workspaceFileDeclaration(id)?.resourcePermission;
      const resource = workspace ?? projectFileDeclaration(id)?.resourcePermission;
      if (!resource) return;
      const read = resource === 'projects.files.read';
      const capability = currentCapabilityId(id);
      const write = capability === 'workspace.files.write';
      return {
        permission: workspace ? (read ? 'sessions.files.read' : 'sessions.files.write') : resource,
        ...(workspace ? { workspace } : {}),
        // Only general reads and journaled writes can recheck a peer grant.
        peer: id !== localFileDefinition.id && (read || write),
        recoverWrite: write || capability === 'workspace.files.edit'
      };
    }
  } satisfies ResourcePolicy
};
