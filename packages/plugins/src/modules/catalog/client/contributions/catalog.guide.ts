import chartMark from '@keeco/shared/assets/spectrum/chart-24.svg';
import type { CatalogGuideContribution } from '@keeco/shared/pluginUI/catalogGuides';
import sections from '../guide-sections.json';
export default {
  order: -1,
  value: {
    sections,
    marks: { 'bench-skillsbench': chartMark },
    load: () => import('../guide').then(({ guides }) => guides)
  } satisfies CatalogGuideContribution
};
