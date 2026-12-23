import type { WorkflowLibrary } from '@keeco/shared/pluginUI/workflowLibrary';
import { WorkflowCreateModal } from '../agentWorkflow/components/WorkflowCreateModal';
import {
  presentWorkflowActor,
  presentWorkflowDescription,
  presentWorkflowDraft,
  presentWorkflowGraphLines,
  presentWorkflowReleaseStatus,
  presentWorkflowUpdatedLine,
  presentWorkflowUsage,
  workflowMatchesDirectory,
  workflowUsersById
} from '../agentWorkflow/model/workflowListPresentation';
import { ExternalWorkflowImportForm } from '../workflowImport';

export default {
  value: {
    WorkflowCreateModal,
    presentWorkflowDescription,
    presentWorkflowActor,
    workflowUsersById,
    presentWorkflowReleaseStatus,
    presentWorkflowDraft,
    presentWorkflowGraphLines,
    presentWorkflowUpdatedLine,
    presentWorkflowUsage,
    workflowMatchesDirectory,
    ExternalWorkflowImportForm
  } satisfies WorkflowLibrary
};
