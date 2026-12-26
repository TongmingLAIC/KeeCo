import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { HomeShortcut } from '@keeco/shared/pluginUI/homeShortcut';
import icon from '../../icon.svg';

export default {
  order: 1,
  value: {
    packageKey: '@keeco/plugins/data',
    icon,
    recommended: true
  } satisfies HomeShortcut
} satisfies Contribution<HomeShortcut>;
