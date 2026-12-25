import type { CatalogDetails } from '../../../composition/slots/catalog.details.js';
import { templatesPackage } from '../public.js';

export default {
  order: 0,
  value: [
    {
      packageKey: templatesPackage,
      contents: { tools: [], skills: [], templateLibrary: '/files?section=templates' }
    }
  ] satisfies CatalogDetails[]
};
