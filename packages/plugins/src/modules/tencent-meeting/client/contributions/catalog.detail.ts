import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { tencentMeetingCatalogDetail } from '../catalogDetail';

export default {
  order: 80,
  value: { detail: tencentMeetingCatalogDetail } satisfies CatalogDetailRegistration
};
