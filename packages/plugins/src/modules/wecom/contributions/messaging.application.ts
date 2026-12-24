import type { MessagingApplicationContribution } from '../../../composition/messaging-applications.js';
import { createWecomPlugin } from '../index.js';
import { wecomMessagingApplication } from '../messaging.js';

export default {
  order: 20,
  value: {
    application: wecomMessagingApplication,
    createPlugin: createWecomPlugin
  } satisfies MessagingApplicationContribution
};
