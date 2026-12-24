import type { PersonalWorkspace } from '../../../composition/slots/personal.workspace.js';
import { shellTools, type Shell } from '../tools.js';

declare module '../../../composition/slots/personal.workspace.js' {
  interface PersonalWorkspaceServices {
    shell: Shell;
  }
}

export default {
  order: 30,
  value: {
    module: 'shell',
    commandSandbox: true,
    create({ service }) {
      const shell = service('shell');
      return { commands: shell ? shellTools(shell) : [] };
    }
  } satisfies PersonalWorkspace
};
