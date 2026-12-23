import type { MessagingApplicationContribution } from '../../../composition/messaging-applications.js';
import { createCredentialBackedChannelPlugin } from '@keeco/channels';
import { createFeishuChannelAdapter } from '../channels.js';
import { feishuMessagingApplication } from '../messaging.js';

export default {
  order: 10,
  value: {
    application: feishuMessagingApplication,
    connectorChannel: {
      name: '@keeco/channels/feishu',
      create: (capture) =>
        createCredentialBackedChannelPlugin(
          feishuMessagingApplication.id,
          (credentials) => createFeishuChannelAdapter({ credentials }),
          capture
        )
    }
  } satisfies MessagingApplicationContribution
};
