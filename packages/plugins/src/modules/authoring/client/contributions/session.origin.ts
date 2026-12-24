import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionOriginProvider } from '@keeco/shared/pluginUI/sessionLifecycle';
import { authoringLaunchPrompt } from '../sessionOrigin';

export default {
  order: 20,
  value: { launchPrompt: authoringLaunchPrompt }
} satisfies Contribution<SessionOriginProvider>;
