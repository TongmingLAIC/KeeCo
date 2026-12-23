import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ResourceSection } from '@keeco/shared/pluginUI/resourceNavigation';
import { Database } from 'lucide-react';
export default {
  order: 20,
  value: [
    {
      key: 'memory',
      label: '记忆',
      href: '/memory/personal',
      areaPrefix: '/memory',
      ownHeading: true,
      hideMobileNavigation: (params, owner) => owner === 'page' && params.has('scope'),
      icon: Database
    }
  ]
} satisfies Contribution<ResourceSection[]>;
