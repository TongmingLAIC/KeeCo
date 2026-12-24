import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { createKleinUIPlugin } from '../index';

export default {
  value: [{ pluginKey: 'keeco.klein', versions: ['0.1.0'], create: createKleinUIPlugin }]
} satisfies Contribution<RuntimeFactory[]>;
