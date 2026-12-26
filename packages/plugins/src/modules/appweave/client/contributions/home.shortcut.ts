import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { HomeShortcut } from '@keeco/shared/pluginUI/homeShortcut';
import icon from '../../icon.svg';

export default {
  order: 2,
  value: {
    packageKey: '@keeco/plugins/appweave',
    icon,
    recommended: true
  } satisfies HomeShortcut
} satisfies Contribution<HomeShortcut>;
