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
    start: [
      'workspace.files.list',
      'workspace.files.read',
      'workspace.files.search',
      'workspace.files.edit',
      'workspace.files.write'
    ],
    script: [
      'workspace.files.list',
      'workspace.files.glob',
      'workspace.files.read',
      'workspace.files.search',
      'workspace.files.definition'
    ],
    atomicWrites: ['workspace.files.write']
  } satisfies SessionPolicy
};
