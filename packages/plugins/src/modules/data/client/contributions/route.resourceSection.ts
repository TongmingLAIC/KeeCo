import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ResourceSection } from '@keeco/shared/pluginUI/resourceNavigation';
import { FolderOpen } from 'lucide-react';
export default {
  order: 50,
  value: [
    {
      key: 'sources',
      label: '已接入资料',
      mobileLabel: '已接入',
      href: '/files/sources',
      icon: FolderOpen
    }
  ]
} satisfies Contribution<ResourceSection[]>;
