import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 0,
  value: {
    module: 'workspace-files',
    roles: [
      { id: 'workspace.files.read', sessionRole: 'workspaceReader' },
      { id: 'workspace.files.write', sessionRole: 'workspaceWriter' },
      { id: 'workspace.files.edit', sessionRole: 'workspaceEditor' }
    ],
    atomicWrites: ['workspace.files.write']
  } satisfies SessionPolicy
};
