import { Mic, MessageSquare, ClipboardCheck } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { meeting: [Mic, MessageSquare, ClipboardCheck] }
  } satisfies CatalogGuideContribution
};
