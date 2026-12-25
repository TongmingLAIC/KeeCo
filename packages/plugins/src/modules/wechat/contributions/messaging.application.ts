import type { MessagingApplicationContribution } from '../../../composition/messaging-applications.js';
import { createWechatPlugin } from '../index.js';
import { wechatMessagingApplication } from '../messaging.js';

export default {
  order: 30,
  value: {
    application: wechatMessagingApplication,
    createPlugin: createWechatPlugin
  } satisfies MessagingApplicationContribution
};
