import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'project-files',
    operations: {
      runProjectProcess: 'project.process.run',
      verifyProjectCases: 'project.capability.verify'
    } as const,
    resolve(id) {
      if (id === 'project.capability.verify' || id === 'project.capability.run')
        return { permission: 'projects.execute', workspace: 'projects.files.read' };
    }
  } satisfies ResourcePolicy
};
