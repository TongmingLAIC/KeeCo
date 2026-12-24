import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RouteLoader } from '@keeco/shared/pluginUI/routes';

export default { value: () => import('../index') } satisfies Contribution<RouteLoader>;
