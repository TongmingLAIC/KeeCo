import type { SessionPolicy } from '../../../composition/session-policy.js';
import catalog from './tool.catalog.js';

export default {
  order: catalog.order,
  value: {
    module: catalog.value.module,
    explicitBinding: catalog.value.groups.flatMap((group) => group.capabilities)
  } satisfies SessionPolicy
};
