import type { ResourceFactory } from '../../../composition/slots/resource.provider.js';
import { modelPublication } from '../capabilities/model.publication.js';

const create: ResourceFactory = (scope) => {
  const provider = modelPublication(scope);
  return { services: provider.services, publication: provider };
};
export default { order: 30, value: create };
