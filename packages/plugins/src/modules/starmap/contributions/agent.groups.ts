import { applyStarmapSchema } from '@keeco/local-schema';
import type { AgentGroupProvider } from '../../../composition/slots/agent.groups.js';
import { StarmapAgentGroups } from '../store.js';

export default {
  order: 10,
  value: {
    open: (engine) => new StarmapAgentGroups(engine),
    async openLocal(database, engine) {
      await applyStarmapSchema(database);
      return new StarmapAgentGroups(engine);
    }
  } satisfies AgentGroupProvider
};
