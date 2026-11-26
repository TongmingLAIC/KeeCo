import {
  createCredentialBackedChannelPlugin,
  type CaptureMessagingInstallation
} from '@keeco/channels';
import { createTelegramChannelAdapter } from './channels.js';
export { telegramMessagingApplication } from './messaging.js';
export * from './channels.js';

/** Messaging is an application contribution; the host owns credentials and its lifetime. */
export function createTelegramPlugin(capture?: CaptureMessagingInstallation) {
  return {
    ...createCredentialBackedChannelPlugin(
      'telegram',
      (credentials) => createTelegramChannelAdapter({ credentials }),
      capture
    ),
    name: '@keeco/plugins/telegram'
  };
}
