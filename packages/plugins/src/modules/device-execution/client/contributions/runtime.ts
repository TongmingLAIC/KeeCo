import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { computerProjection, createComputerUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: computerProjection.key,
      versions: [computerProjection.version],
      create: createComputerUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
