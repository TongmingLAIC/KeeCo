import { createWorkflowAuthoringTools } from '../index.js';

export default {
  order: 20,
  value: [
    {
      order: 20,
      create: ({
        authoring
      }: {
        authoring?: Parameters<typeof createWorkflowAuthoringTools>[0];
      }) => (authoring ? createWorkflowAuthoringTools(authoring) : [])
    }
  ]
};
