import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionOriginProvider } from '@keeco/shared/pluginUI/sessionLifecycle';
import { projectOrigin } from '../sessionOrigin';

export default {
  order: 10,
  value: { match: projectOrigin }
} satisfies Contribution<SessionOriginProvider>;
