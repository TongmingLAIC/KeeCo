import { FileText, FileSpreadsheet, PanelTop } from 'lucide-react';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
export default {
  value: {
    features: { documents: [FileText, FileSpreadsheet, PanelTop] }
  } satisfies CatalogGuideContribution
};
