import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionOriginProvider } from '@keeco/shared/pluginUI/sessionLifecycle';
import { automationOrigin, automationLaunchPrompt } from '../sessionOrigin';

export default {
  order: 30,
  value: { match: automationOrigin, launchPrompt: automationLaunchPrompt }
} satisfies Contribution<SessionOriginProvider>;
