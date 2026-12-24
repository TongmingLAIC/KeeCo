import type { MemoryHost } from '../../../composition/slots/memory.host.js';
import { memoryOrganizationPlugin } from '../organization.js';
import { memoryRoutes, saveMemoryDocumentRoute, memoryUnavailable } from '../routes.js';
import { memoryManagement, memoryMcpServerName, hostedMemoryDeclaration } from '../public.js';
import {
  createMemoryServerHost,
  createManagedMemoryEngine,
  managedMemory
} from '../capabilities/memory.server.js';
import { openLocalLinkeeMem } from '../host/local-client.js';
import {
  browsableMemoryLibraries,
  readyMemoryLibraries,
  ownedMemoryLibraryComponent
} from '../host/library-registration.js';
import { libraryAccess, commands } from '../host/library-access.js';
import { experienceOperations, executeExperienceAction } from '../experience-workflow.js';
export default {
  order: 0,
  value: {
    async mountOrganization(ctx) {
      if (!ctx.get('memoryOrganization'))
        await ctx.plugin({ ...memoryOrganizationPlugin, inject: ['memory'] });
    },
    memoryRoutes,
    saveMemoryDocumentRoute,
    memoryUnavailable,
    memoryManagement,
    memoryMcpServerName,
    hostedMemoryDeclaration,
    managedMemory,
    createMemoryServerHost,
    createManagedMemoryEngine,
    openLocalLinkeeMem,
    browsableMemoryLibraries,
    readyMemoryLibraries,
    ownedMemoryLibraryComponent,
    libraryAccess,
    commands,
    experienceOperations,
    executeExperienceAction
  } satisfies MemoryHost
};
