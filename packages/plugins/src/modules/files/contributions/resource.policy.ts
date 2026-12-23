import type { ResourcePolicy } from '../../../composition/resource-policy.js';

export default {
  order: 0,
  value: {
    module: 'files',
    operations: {
      readFile: 'files.read',
      listFiles: 'files.list',
      manageFiles: 'files.manage'
    } as const,
    hostPermissions: ['files.list', 'files.read', 'files.manage', 'files.import'],
    boundReads: ['files.list', 'files.read']
  } as const satisfies ResourcePolicy
};
