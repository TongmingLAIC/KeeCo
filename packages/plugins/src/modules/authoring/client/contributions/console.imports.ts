import { lazy } from 'react';
export default {
  value: {
    '@keeco/plugins/authoring/client/agentWorkflow': async () => ({
      ...(await import('@keeco/plugins/authoring/client/agentWorkflow/workbenchKind')),
      AgentWorkflowAuthoring: lazy(async () => ({
        default: (await import('@keeco/plugins/authoring/client/agentWorkflow'))
          .AgentWorkflowAuthoring
      }))
    }),
    '@keeco/plugins/authoring/client/agentWorkflow/useResolvedAvatarUrl': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/useResolvedAvatarUrl'),
    '@keeco/plugins/authoring/client/agentWorkflow/authoringIdentity': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/authoringIdentity'),
    '@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowCreateModal': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowCreateModal'),
    '@keeco/plugins/authoring/client/agentWorkflow/model/agentCatalogPresentation': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/model/agentCatalogPresentation'),
    '@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory'),
    '@keeco/plugins/authoring/client/agentWorkflow/model/agentStudioAccess': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/model/agentStudioAccess'),
    '@keeco/plugins/authoring/client/agentWorkflow/model/workflowExecutionPresentation': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/model/workflowExecutionPresentation'),
    '@keeco/plugins/authoring/client/agentWorkflow/model/workflowListPresentation': () =>
      import('@keeco/plugins/authoring/client/agentWorkflow/model/workflowListPresentation'),
    '@keeco/plugins/authoring/client/api/agentLifecycle': () =>
      import('@keeco/plugins/authoring/client/api/agentLifecycle'),
    '@keeco/plugins/authoring/client/hooks/agentLifecycle': () =>
      import('@keeco/plugins/authoring/client/hooks/agentLifecycle'),
    '@keeco/plugins/authoring/client/workflowImport': () =>
      import('@keeco/plugins/authoring/client/workflowImport')
  }
};
