import { ChartColumn, Activity, SquareTerminal } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { monitor: [ChartColumn, Activity, SquareTerminal] }
  } satisfies CatalogGuideContribution
};
