import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionObserver } from '@keeco/shared/pluginUI/sessionLifecycle';
import { deliveryObserver } from '../monitorDelivery';

export default { value: deliveryObserver } satisfies Contribution<SessionObserver>;
