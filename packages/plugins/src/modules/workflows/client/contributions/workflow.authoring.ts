import type { WorkflowAuthoring } from '@keeco/shared/pluginUI/workflowAuthoring';
import { workflowApi } from '../api/workflow';
import { workflowInstallationApi } from '../api/workflowInstallations';

export default { value: { workflowApi, workflowInstallationApi } satisfies WorkflowAuthoring };
