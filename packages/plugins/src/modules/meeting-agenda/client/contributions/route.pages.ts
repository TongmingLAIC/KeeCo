import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: 'agenda',
      mount: 'session',
      load: async () => ({ default: (await import('../index')).MeetingAgendaSurface })
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
