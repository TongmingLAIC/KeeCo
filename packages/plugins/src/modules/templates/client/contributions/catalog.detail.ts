import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { templateCatalogDetail } from '../catalogDetail';

export default {
  order: 130,
  value: { detail: templateCatalogDetail } satisfies CatalogDetailRegistration
};
