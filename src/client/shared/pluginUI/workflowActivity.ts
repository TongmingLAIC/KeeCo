import { optionalContribution } from './discovery';
import type { WorkflowExecutionObservationView } from '@keeco/shared/api';
interface WorkflowActivityNodeRow {
  id: string;
  nodeId: string;
  nodeKind: string;
  pathId: string;
  parentPathId?: string;
  parentIteration?: number;
  iteration?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  title: string;
  kindTitle: string;
  status: string;
  statusLabel: string;
  iterationLabel?: string;
  attemptNumber: number;
  failureCode?: string;
  childExecutionId?: string;
  childFailureCode?: string;
  latencyLabel?: string;
}
interface WorkflowActivityPresentation {
  executionId: string;
  status: string;
  statusLabel: string;
  terminal: boolean;
  nodeRows: WorkflowActivityNodeRow[];
  runningCount: number;
  succeededCount: number;
  failedCount: number;
}

export interface WorkflowActivity {
  presentWorkflowActivity(
    observation: WorkflowExecutionObservationView
  ): WorkflowActivityPresentation;
}

export const workflowActivity = optionalContribution<WorkflowActivity>(
  'workflow.activity',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workflow.activity.ts',
    { eager: true, import: 'default' }
  )
);
