import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { starmapCatalogDetail } from '../index';

export default {
  order: 140,
  value: { detail: starmapCatalogDetail } satisfies CatalogDetailRegistration
};
