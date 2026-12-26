import type { WorkspaceProjectContribution } from './workspaceProjectDetails';

export interface WorkspaceProjectAgendaContribution {
  useProjectContribution(
    projectId: string | null,
    subjectId?: string
  ): WorkspaceProjectContribution | undefined;
}
