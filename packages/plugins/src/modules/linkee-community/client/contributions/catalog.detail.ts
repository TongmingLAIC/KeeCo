import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { communityCatalogDetail } from '../catalogDetail';

export default {
  order: 110,
  value: { detail: communityCatalogDetail } satisfies CatalogDetailRegistration
};
