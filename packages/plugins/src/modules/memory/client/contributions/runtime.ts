import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { linkeeMemConnection, memoryManagement } from '../../public';
import { createLinkeeMemLibraryUIPlugin, createMemoryUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: memoryManagement.key,
      versions: [memoryManagement.version],
      create: ({ Frame, QueryMessage }) => createMemoryUIPlugin({ Frame, QueryMessage })
    },
    {
      pluginKey: linkeeMemConnection.serverName,
      versions: [memoryManagement.version],
      create: createLinkeeMemLibraryUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
