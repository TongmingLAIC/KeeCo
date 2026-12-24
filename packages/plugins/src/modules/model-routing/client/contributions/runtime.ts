import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import modelRoutingProjection from '../../web-ui';
import { createModelRoutingUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: modelRoutingProjection.key,
      versions: [modelRoutingProjection.version],
      create: createModelRoutingUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
