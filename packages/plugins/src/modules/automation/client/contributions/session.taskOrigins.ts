import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionTaskOrigins } from '@keeco/shared/pluginUI/sessionLifecycle';
import { automationTaskOrigins } from '../sessionApproval';

export default { value: automationTaskOrigins } satisfies Contribution<SessionTaskOrigins>;
