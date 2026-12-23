import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import meeting from '@keeco/shared/assets/mobile/capabilities/catalog/meeting.svg';
import voice from '@keeco/shared/assets/mobile/capabilities/catalog/voice.svg';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';

export default {
  order: 60,
  value: [
    {
      id: 'meeting-records',
      searchOrder: 10,
      group: 'common',
      icon: meeting,
      title: () => copy('会议记录'),
      to: '/files/meetings',
      Description: () => copy('实时转写，整理纪要和待办')
    },
    {
      id: 'voice',
      group: 'more',
      icon: voice,
      title: () => copy('友声'),
      to: marketPluginsPath + '?' + new URLSearchParams({ plugin: '@keeco/plugins/meeting' }),
      returnTo: 'market',
      Description: () => copy('实时倾听与会议回顾')
    }
  ] satisfies MobileTool[]
};
