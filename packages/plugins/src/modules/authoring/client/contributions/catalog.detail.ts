import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { creationCatalogDetail } from '../creation';

export default {
  order: 10,
  value: { detail: creationCatalogDetail } satisfies CatalogDetailRegistration
};
