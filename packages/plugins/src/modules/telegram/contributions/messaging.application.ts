import type { MessagingApplicationContribution } from '../../../composition/messaging-applications.js';
import { createTelegramPlugin } from '../index.js';
import { canonicalTelegramAccount } from '../account.js';
import { telegramMessagingApplication } from '../messaging.js';

export default {
  order: 50,
  value: {
    application: telegramMessagingApplication,
    createPlugin: createTelegramPlugin,
    canonicalizeAccount: canonicalTelegramAccount
  } satisfies MessagingApplicationContribution
};
