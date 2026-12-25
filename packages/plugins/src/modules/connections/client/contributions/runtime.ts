import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { createConnectionsUIPlugin } from '../index';

export default {
  value: [
    { pluginKey: 'keeco.connections', versions: ['0.1.0'], create: createConnectionsUIPlugin }
  ]
} satisfies Contribution<RuntimeFactory[]>;
