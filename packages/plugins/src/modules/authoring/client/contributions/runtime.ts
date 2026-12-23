import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { createKeeCoCreationUIPlugin } from '../creation';

export default {
  value: [{ pluginKey: 'keeco.creation', versions: ['0.1.0'], create: createKeeCoCreationUIPlugin }]
} satisfies Contribution<RuntimeFactory[]>;
