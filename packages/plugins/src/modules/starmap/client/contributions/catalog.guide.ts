import { Network, Smartphone, ShieldCheck } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { starmap: [Network, Smartphone, ShieldCheck] }
  } satisfies CatalogGuideContribution
};
