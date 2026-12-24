import { resolveMailProductApps } from '@keeco/config';
import { createMailPlugin } from '../entry.js';
import type { PersonalConnection } from '../../../composition/slots/personal.connection.js';

export default {
  order: 20,
  value: {
    id: 'mail',
    aliases: ['google-mail', 'microsoft-mail'],
    registration({ platform, localOrigin, configuration, resolveSystemProxy }) {
      if (platform === 'mobile') return;
      return {
        name: '@keeco/plugins/mail',
        plugin: createMailPlugin({
          localOrigin,
          productApps: resolveMailProductApps(configuration('mailConnections')),
          ...(resolveSystemProxy ? { resolveSystemProxy } : {})
        })
      };
    }
  } satisfies PersonalConnection
};
