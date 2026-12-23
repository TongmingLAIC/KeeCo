import type { PersonalWorkspace } from '../../../composition/slots/personal.workspace.js';
import { localFileDefinitionTool, projectFileNativeTools } from '../index.js';

export default {
  order: 5,
  value: {
    module: 'workspace-files',
    create(host) {
      const definition = host.projectFiles?.definition;
      return {
        workspace: [
          ...projectFileNativeTools(() => host),
          ...(definition ? [localFileDefinitionTool(definition)] : [])
        ]
      };
    }
  } satisfies PersonalWorkspace
};
