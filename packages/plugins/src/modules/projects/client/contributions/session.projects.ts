import { mobileProjectDirectory } from '../navigation/mobileProjectDirectory';
import { useTurnProjectFiles, TurnProjectFiles } from '../session/TurnProjectFiles';
import * as projects from '../projectApi';
import { ProjectMark } from '../session/ProjectAppearance';
import { ProjectFolderLocation } from '../session/ProjectAuxiliaryFolders';
import { CreateProjectDialog, ProjectPicker, projectMessage } from '../session/ProjectControls';
import { ProjectRevisionBody } from '../session/ProjectRevisionBody';

import { CapabilityProjectDialog } from '../workspace/CapabilityProjectDialog';
const value = {
  CapabilityProjectDialog,
  mobileDirectory: mobileProjectDirectory,
  CreateDialog: CreateProjectDialog,
  useTurnFiles: useTurnProjectFiles,
  TurnFiles: TurnProjectFiles,
  Picker: ProjectPicker,
  Mark: ProjectMark,
  FolderLocation: ProjectFolderLocation,
  RevisionBody: ProjectRevisionBody,
  readProjectFileBlob: (...args: Parameters<typeof projects.readProjectFileBlob>) =>
    projects.readProjectFileBlob(...args),
  message: projectMessage,
  getProject: (id: string) => projects.getProject(id),
  managementHref: (id: string) => projects.projectManagementHref(id),
  listProjects: () => projects.listProjects()
};

export default { value };
