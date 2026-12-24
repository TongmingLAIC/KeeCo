import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { recordingCatalogDetail } from '../catalogDetail';

export default {
  order: 50,
  value: { detail: recordingCatalogDetail } satisfies CatalogDetailRegistration
};
