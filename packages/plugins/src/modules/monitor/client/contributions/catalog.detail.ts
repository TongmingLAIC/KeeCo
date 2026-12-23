import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { monitorCatalogDetail } from '../index';

export default {
  order: 30,
  value: { detail: monitorCatalogDetail } satisfies CatalogDetailRegistration
};
