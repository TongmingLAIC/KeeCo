import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { memoryCatalogDetail, memoryOwnsCatalogLifecycle } from '../catalogDetail';

export default {
  order: 120,
  value: {
    detail: memoryCatalogDetail,
    ownsLifecycle: memoryOwnsCatalogLifecycle
  } satisfies CatalogDetailRegistration
};
