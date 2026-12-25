import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { CatalogMarketRoute } from '@keeco/shared/pluginUI/catalogRoutes';
import { memoryMarketRoute } from '../marketRoute';

export default { order: 10, value: memoryMarketRoute } satisfies Contribution<CatalogMarketRoute>;
