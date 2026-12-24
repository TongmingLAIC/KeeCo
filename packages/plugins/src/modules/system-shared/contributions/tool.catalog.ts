import { desktopFileToolIds } from '../../../libraries/desktop/files.js';
import { desktopFileCopy, localPathSearchId } from '../desktop-file-copy.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 130,
  value: {
    module: 'desktop-files',
    entrypoint: '@keeco/plugins/system-shared/desktop-files',
    owner: 'packages/plugins/src/modules/system-shared/desktop-files.ts',
    status: 'migrated',
    providerNames: { 本机文件: 'Local files' },
    groups: [
      {
        provider: { id: '@keeco/desktop-files', name: '本机文件' },
        capabilities: [localPathSearchId, ...desktopFileToolIds]
      }
    ],
    ...desktopFileCopy
  } satisfies ToolCatalogContribution
};
