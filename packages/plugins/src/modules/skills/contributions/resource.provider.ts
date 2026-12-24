import type { ResourceFactory } from '../../../composition/slots/resource.provider.js';
import { skillPublication } from '../capabilities/skill.publication.js';

const create: ResourceFactory = (scope) => {
  const provider = skillPublication(scope);
  return { services: provider.services, installation: provider, publication: provider };
};
export default { order: 20, value: create };
