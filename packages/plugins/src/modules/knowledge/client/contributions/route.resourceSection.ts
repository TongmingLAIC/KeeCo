import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ResourceSection } from '@keeco/shared/pluginUI/resourceNavigation';
import { BookOpen } from 'lucide-react';
export default {
  order: 10,
  value: [
    {
      key: 'knowledge',
      label: '知识库',
      href: '/knowledge',
      areaPrefix: '/knowledge',
      icon: BookOpen
    }
  ]
} satisfies Contribution<ResourceSection[]>;
