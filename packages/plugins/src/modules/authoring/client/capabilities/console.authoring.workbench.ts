import { lazy } from 'react';

export {
  resolveAgentWorkbenchKind,
  resolveAgentWorkbenchMode
} from '../agentWorkflow/workbenchKind';
export type { AgentImportStudioKind } from '../agentWorkflow/model/agentStudioAccess';
export type { AgentWorkflowAuthoringNavigation } from '../agentWorkflow/AgentWorkflowAuthoring';
export const AgentWorkflowAuthoring = lazy(() => import('../agentWorkflow/AgentWorkflowAuthoring'));
