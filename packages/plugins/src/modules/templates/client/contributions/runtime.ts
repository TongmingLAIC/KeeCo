import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import templatesProjection from '../../web-ui';
import { createTemplatesUIPlugin } from '../plugin';

export default {
  value: [
    {
      pluginKey: templatesProjection.key,
      versions: [templatesProjection.version],
      requires: [{ id: 'keeco.office', version: '0.1.0', optional: true }],
      create: (_host, dependencies) => createTemplatesUIPlugin(dependencies.has('keeco.office'))
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
