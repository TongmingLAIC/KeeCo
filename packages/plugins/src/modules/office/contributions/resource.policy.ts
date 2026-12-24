import {
  documentApplicationPermission,
  OFFICE_USE_CAPABILITY,
  officeToolOperation
} from '@keeco/office/task-policy';
import type { ResourcePolicy } from '../../../composition/resource-policy.js';

export default {
  order: 0,
  value: {
    module: 'office',
    resolve(id, args) {
      const operation = officeToolOperation(id, args);
      // Discovery can show the read setting. A real call must declare its operation.
      const fallback = id === OFFICE_USE_CAPABILITY && args === undefined ? 'documents.read' : id;
      return { permission: documentApplicationPermission(operation ?? '') ?? fallback };
    }
  } satisfies ResourcePolicy
};
