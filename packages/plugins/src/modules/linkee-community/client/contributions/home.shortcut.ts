import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { HomeShortcut } from '@keeco/shared/pluginUI/homeShortcut';
import icon from '../../icon.svg';

export default {
  order: 0,
  value: {
    packageKey: '@keeco/plugins/linkee-community',
    icon,
    recommended: true
  } satisfies HomeShortcut
} satisfies Contribution<HomeShortcut>;
