import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { gitResourcePermission, gitToolDeclaration } from '../tools.js';

export default {
  order: 0,
  value: {
    module: 'git',
    web(id) {
      const git = gitToolDeclaration(id);
      if (git?.sideEffect === 'none')
        return { schema: git.schema, domains: ['projects'], sessionRequired: true };
    },
    resolve(id) {
      const workspace = gitResourcePermission(id);
      if (!workspace) return;
      return {
        permission:
          workspace === 'projects.files.read' ? 'sessions.files.read' : 'sessions.files.write',
        workspace
      };
    }
  } satisfies ResourcePolicy
};
