import type { CatalogManagementRoute } from '@keeco/shared/pluginUI/catalogRoutes';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import { modelRoutingManagement } from '../../public';

export default { value: modelRoutingManagement } satisfies Contribution<CatalogManagementRoute>;
