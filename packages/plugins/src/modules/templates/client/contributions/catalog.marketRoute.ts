import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { CatalogMarketRoute } from '@keeco/shared/pluginUI/catalogRoutes';
import { templateMarketRoute } from '../marketRoute';

export default { order: 20, value: templateMarketRoute } satisfies Contribution<CatalogMarketRoute>;
