import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/files/meetings',
      resources: true,
      accountTitle: '会议记录',
      load: () => import('../MeetingRecordsPage')
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
