import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionTaskOrigins } from '@keeco/shared/pluginUI/sessionLifecycle';
import { meetingTaskOrigins } from '../sessionTelemetry';

export default { value: meetingTaskOrigins } satisfies Contribution<SessionTaskOrigins>;
