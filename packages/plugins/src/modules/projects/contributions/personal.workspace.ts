import type { PersonalWorkspace } from '../../../composition/slots/personal.workspace.js';
import { createLocalProjectFoldersPlugin } from '../local-folders.js';
import { projectContextTools } from '../tools.js';

export default {
  order: 15,
  value: {
    module: 'projects',
    folders: createLocalProjectFoldersPlugin,
    create({ projects }) {
      return { commands: projects ? projectContextTools(() => ({ projects })) : [] };
    }
  } satisfies PersonalWorkspace
};
