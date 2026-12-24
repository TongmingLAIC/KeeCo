import type { CatalogNativeFallback } from '@keeco/shared/pluginUI/catalogRoutes';
import { TemplateUnavailable } from '../TemplateUnavailable';

export default {
  value: {
    path: '/market/templates',
    section: 'templates',
    View: TemplateUnavailable
  } satisfies CatalogNativeFallback
};
