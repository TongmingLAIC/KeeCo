import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { createAutomationUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: 'keeco.automation',
      versions: ['0.1.0'],
      create: ({ Frame, QueryMessage, MessageText }) =>
        createAutomationUIPlugin({ Frame, QueryMessage, MessageText })
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
