import { Search, NotebookText, Users } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: { features: { memory: [Search, NotebookText, Users] } } satisfies CatalogGuideContribution
};
