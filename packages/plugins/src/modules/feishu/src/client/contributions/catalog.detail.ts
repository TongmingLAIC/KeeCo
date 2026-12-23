import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { feishuCatalogDetail } from '../catalogDetail';

export default {
  order: 90,
  value: { detail: feishuCatalogDetail } satisfies CatalogDetailRegistration
};
