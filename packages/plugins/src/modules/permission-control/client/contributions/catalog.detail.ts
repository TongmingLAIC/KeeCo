import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { permissionCatalogDetail } from '../index';

export default {
  order: 40,
  value: { detail: permissionCatalogDetail } satisfies CatalogDetailRegistration
};
