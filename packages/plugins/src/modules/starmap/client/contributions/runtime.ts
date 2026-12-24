import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import starmapProjection from '../../web-ui';
import { createStarmapUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: starmapProjection.key,
      versions: [starmapProjection.version],
      create: createStarmapUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
