import type { AgentWorkbench } from '@keeco/shared/pluginUI/agentWorkbench';
import { lazy } from 'react';
const value = lazy(() => import('../agentWorkflow/AgentWorkflowAuthoring'));
export default { value: value satisfies AgentWorkbench };
