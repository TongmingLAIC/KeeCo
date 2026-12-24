import { NATIVE_SKILL_PRODUCER } from '@keeco/contracts';
import { isSkillSource } from '../skill-dependency.js';
import type { ResourceFactory } from '../../../composition/slots/resource.provider.js';
import { agentPublication } from '../capabilities/agent.publication.js';

const create: ResourceFactory = (scope, lookup) => {
  const provider = agentPublication(scope, () => {
    const source = lookup(NATIVE_SKILL_PRODUCER);
    return isSkillSource(source) ? source : undefined;
  });
  return {
    services: provider.services,
    installation: provider,
    publication: {
      identity: provider.identity,
      get source() {
        return provider.source;
      },
      async isRevoked(itemId, versionId) {
        return (await provider.source?.isPublicationRevoked(itemId, versionId)) ?? false;
      }
    }
  };
};
export default { order: 10, value: create };
