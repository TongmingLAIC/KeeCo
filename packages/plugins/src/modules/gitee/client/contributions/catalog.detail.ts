import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { giteeCatalogDetail } from '../catalogDetail';

export default {
  order: 70,
  value: { detail: giteeCatalogDetail } satisfies CatalogDetailRegistration
};
