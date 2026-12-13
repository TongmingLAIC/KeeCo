import type { BuiltinToolContribution } from '../types.js';
import {
  workManagementSpecsFor,
  workManagementToolsFor,
  type WorkManagement
} from '../work-management/index.js';
import { projectContextTools } from './tools.js';

/**
 * Projects: project CRUD, archive/restore and material
 * management (shared management service) and related
 * session search.
 */
export const projectManagementSpecs = workManagementSpecsFor('project');

export function projectManagementTools(
  resolve: () => WorkManagement | undefined
): BuiltinToolContribution[] {
  return workManagementToolsFor('project', resolve);
}

export { projectContextTools };
export type { ProjectCall } from './tools.js';
export { LocalProjectFolders, createLocalProjectFoldersPlugin } from './local-folders.js';
export { localPathSearchTool } from '../workspace-files/local-path-search.js';

export { PROJECT_APPLICATION_PERMISSIONS } from './application-policy.js';
export type {
  ProjectApplicationGuard,
  ProjectApplicationPermission,
  ProjectApplicationPrincipal
} from './application-policy.js';
