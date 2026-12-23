import { optionalContribution } from './discovery';
import type {
  Workflow,
  WorkflowGraphSummary,
  WorkflowUsageSummary
} from '@keeco/shared/api/types/workflow';
export type WorkflowAttentionFilter = 'all' | 'unchecked' | NonNullable<Workflow['attention']>;
export type WorkflowReleaseFilter = 'all' | NonNullable<Workflow['releaseStatus']>;
interface WorkflowGraphLines {
  count?: string;
  detail: string;
}
interface WorkflowDraftLines {
  lines: string[];
}
interface WorkflowUserSource {
  id?: string;
  displayName?: string;
  name?: string;
  email?: string;
}
interface WorkflowStatusView {
  label: string;
  color?: string;
  detail?: string;
}
interface WorkflowActorView {
  label: string;
  detail?: string;
}
interface WorkflowUserView {
  displayName: string;
  email?: string;
}
interface WorkflowCreateModalProps {
  presentation?: 'modal' | 'drawer';
  open: boolean;
  onCancel: () => void;
  onCreated: (workflow: Workflow) => void;
}

export interface WorkflowLibrary {
  WorkflowCreateModal(props: WorkflowCreateModalProps): React.ReactNode;
  presentWorkflowDescription(description?: string): string;
  presentWorkflowActor(
    value?: string,
    usersById?: ReadonlyMap<string, WorkflowUserView>
  ): WorkflowActorView;
  workflowUsersById(
    users?: Iterable<WorkflowUserSource> | null,
    currentUser?: WorkflowUserSource | null
  ): Map<string, WorkflowUserView>;
  presentWorkflowReleaseStatus(status: Workflow['releaseStatus']): WorkflowStatusView;
  presentWorkflowDraft(
    workflow: Pick<Workflow, 'attention' | 'issueCount' | 'version'>
  ): WorkflowDraftLines;
  presentWorkflowGraphLines(graph?: WorkflowGraphSummary): WorkflowGraphLines;
  presentWorkflowUpdatedLine(actor: string, time: string): string;
  presentWorkflowUsage(usage?: WorkflowUsageSummary): WorkflowStatusView;
  workflowMatchesDirectory(
    workflow: Workflow,
    filter: {
      keyword: string;
      release: WorkflowReleaseFilter;
      attention: WorkflowAttentionFilter;
    },
    usersById?: ReadonlyMap<string, WorkflowUserView>
  ): boolean;
  ExternalWorkflowImportForm(props: {
    onImported(workflowId: string): void;
    onCancel?: () => void;
  }): React.ReactNode;
}

export const workflowLibrary = optionalContribution<WorkflowLibrary>(
  'workflow.library',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workflow.library.ts',
    { eager: true, import: 'default' }
  )
);
