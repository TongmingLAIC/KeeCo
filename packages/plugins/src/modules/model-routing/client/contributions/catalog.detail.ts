import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { modelRoutingCatalogDetail } from '../catalogDetail';

export default {
  order: 20,
  value: { detail: modelRoutingCatalogDetail } satisfies CatalogDetailRegistration
};
