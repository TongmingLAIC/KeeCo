import type { WebConnectorContribution } from '../../../composition/slots/web.connector.js';
import { authMethodRegistration } from '../../../composition/connection-auth.js';
import { createFeishuAppAuthMethod, createFeishuPlugin } from '@keeco/plugins/feishu';
import { createFeishuDirectoryLoader } from '../directory.js';
import { feishuMessagingApplication } from '../messaging.js';

export default {
  order: 10,
  value: {
    provider: feishuMessagingApplication.id,
    account: {
      packageKey: feishuMessagingApplication.packageName,
      label: feishuMessagingApplication.title,
      aliases: ['feishu-calendar'],
      enterpriseConfiguration: true,
      directory: {
        read: (context) => context.get('feishuDirectory'),
        create: createFeishuDirectoryLoader,
        platformLoginEnabled: (host) => host.feishu_enabled === true
      }
    },
    application({ controls, ...host }) {
      return {
        name: feishuMessagingApplication.packageName,
        plugin: createFeishuPlugin({
          ...host,
          kind: 'web',
          appAuth: authMethodRegistration(
            '@keeco/connections/auth-client-credentials',
            createFeishuAppAuthMethod(),
            controls
          ).plugin
        })
      };
    }
  } satisfies WebConnectorContribution
};
