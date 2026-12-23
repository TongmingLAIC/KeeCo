import type { BuiltinToolContribution } from '../../types.js';
import { projectManagementTools, projectContextTools } from '../index.js';
import type { ProjectToolHost } from '../tools.js';
import type { ManagementPort } from '../../../composition/workspace-management.js';

type Options = { session: () => (ProjectToolHost & { management?: ManagementPort }) | null };

export default {
  order: 70,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return [
        ...projectManagementTools(() => options.session()?.management),
        ...projectContextTools(options.session)
      ];
    }
  }
};
