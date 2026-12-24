import type { MessagingApplicationContribution } from '../../../composition/messaging-applications.js';
import { createDingtalkPlugin } from '../index.js';
import { dingtalkMessagingApplication } from '../messaging.js';

export default {
  order: 40,
  value: {
    application: dingtalkMessagingApplication,
    createPlugin: createDingtalkPlugin
  } satisfies MessagingApplicationContribution
};
