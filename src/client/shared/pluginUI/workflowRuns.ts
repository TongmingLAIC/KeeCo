import { optionalContribution } from './discovery';
import type { WorkflowExecutionView } from '@keeco/shared/api';
interface WorkflowExecutionStatusPresentation {
  label: string;
  color: string;
}
interface WorkflowFailurePresentation {
  title: string;
  guidance: string;
}

export interface WorkflowRuns {
  workflowExecutionStatusPresentation(
    status: string,
    attention?: WorkflowExecutionView['attention']
  ): WorkflowExecutionStatusPresentation;
  workflowFailurePresentation(failureCode: string): WorkflowFailurePresentation;
  workflowEffectStatusLabel(status: string): string;
}

export const workflowRuns = optionalContribution<WorkflowRuns>(
  'workflow.runs',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workflow.runs.ts',
    { eager: true, import: 'default' }
  )
);
