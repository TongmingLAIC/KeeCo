import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { githubCatalogDetail } from '../catalogDetail';

export default {
  order: 60,
  value: { detail: githubCatalogDetail } satisfies CatalogDetailRegistration
};
