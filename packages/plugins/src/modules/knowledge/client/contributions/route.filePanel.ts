import { lazy } from 'react';
import { Users } from 'lucide-react';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { FilePanel } from '@keeco/shared/pluginUI/resourceNavigation';

export default {
  order: 40,
  value: [
    {
      key: 'tenant',
      label: '共享资料',
      mobileLabel: '共享',
      icon: Users,
      View: lazy(() => import('../SharedKnowledgeBrowser'))
    }
  ]
} satisfies Contribution<FilePanel[]>;
