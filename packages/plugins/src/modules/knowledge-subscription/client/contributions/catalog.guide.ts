import { Globe, SlidersHorizontal, FileText } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { 'knowledge-subscription': [Globe, SlidersHorizontal, FileText] }
  } satisfies CatalogGuideContribution
};
