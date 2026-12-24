import { Database, Search, BookOpen } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: { features: { data: [Database, Search, BookOpen] } } satisfies CatalogGuideContribution
};
