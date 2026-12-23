import type { ApplicationStartup } from '@keeco/shared/pluginUI/applicationStartup';
import { useTodoNotificationNavigation } from '../useTodoNotificationNavigation';

export default {
  order: 10,
  value: { useStartup: useTodoNotificationNavigation } satisfies ApplicationStartup
};
