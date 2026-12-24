import { agentCreatorTools, agentOptimizerTools, createAgentAuthoringTools } from '../index.js';

export default {
  order: 10,
  value: [
    {
      order: 10,
      create: ({ authoring }: { authoring?: Parameters<typeof createAgentAuthoringTools>[0] }) =>
        authoring ? createAgentAuthoringTools(authoring) : []
    },
    {
      order: 50,
      create: ({ creator }: { creator?: Parameters<typeof agentCreatorTools>[0] }) =>
        creator ? agentCreatorTools(creator) : []
    },
    {
      order: 70,
      create: ({ optimization }: { optimization?: Parameters<typeof agentOptimizerTools>[0] }) =>
        optimization ? agentOptimizerTools(optimization) : []
    }
  ]
};
