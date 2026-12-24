import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ResourceSection } from '@keeco/shared/pluginUI/resourceNavigation';
import { Video } from 'lucide-react';
export default {
  order: 60,
  value: [
    {
      key: 'meetings',
      label: '会议记录',
      href: '/files/meetings',
      listed: false,
      ownHeading: true,
      hideMobileNavigation: () => true,
      icon: Video
    }
  ]
} satisfies Contribution<ResourceSection[]>;
