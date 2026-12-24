import { Search, Link2, Send } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { 'linkee-community': [Search, Link2, Send] }
  } satisfies CatalogGuideContribution
};
