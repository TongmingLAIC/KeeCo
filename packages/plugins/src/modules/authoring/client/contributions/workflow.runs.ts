import type { WorkflowRuns } from '@keeco/shared/pluginUI/workflowRuns';
import {
  workflowEffectStatusLabel,
  workflowExecutionStatusPresentation,
  workflowFailurePresentation
} from '../agentWorkflow/model/workflowExecutionPresentation';

export default {
  value: {
    workflowEffectStatusLabel,
    workflowExecutionStatusPresentation,
    workflowFailurePresentation
  } satisfies WorkflowRuns
};
