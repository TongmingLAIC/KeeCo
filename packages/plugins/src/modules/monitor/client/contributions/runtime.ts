import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import monitorProjection from '../../web-ui';
import { createMonitorUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: monitorProjection.key,
      versions: [monitorProjection.version],
      create: createMonitorUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
