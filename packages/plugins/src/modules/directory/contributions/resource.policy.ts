import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { directoryCapabilityIds, directorySearchSchema } from '../capabilities.js';

export default {
  order: 0,
  value: {
    module: 'directory',
    web(id) {
      if (directoryCapabilityIds.some((capability) => capability === id))
        return { schema: directorySearchSchema };
    }
  } satisfies ResourcePolicy
};
