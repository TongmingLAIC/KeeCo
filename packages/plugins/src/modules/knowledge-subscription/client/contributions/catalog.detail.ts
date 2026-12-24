import type { CatalogDetailRegistration } from '@keeco/shared/pluginUI/catalogDetail';
import { knowledgeSubscriptionCatalogDetail } from '../index';

export default {
  order: 100,
  value: { detail: knowledgeSubscriptionCatalogDetail } satisfies CatalogDetailRegistration
};
