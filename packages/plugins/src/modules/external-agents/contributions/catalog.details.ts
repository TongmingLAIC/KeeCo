import type { CatalogDetails } from '../../../composition/slots/catalog.details.js';
import { externalAgentPlugins } from '../plugin-catalog.js';
export default {
  order: 0,
  value: externalAgentPlugins.map(({ entry, definition }) => ({
    packageKey: entry.name,
    externalAgentProvider: definition.provider
  })) satisfies CatalogDetails[]
};
