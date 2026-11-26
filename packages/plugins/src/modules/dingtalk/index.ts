import {
  createCredentialBackedChannelPlugin,
  type CaptureMessagingInstallation
} from '@keeco/channels';
import { createDingtalkChannelAdapter } from './channels.js';
export { dingtalkMessagingApplication } from './messaging.js';
export * from './channels.js';

/** Messaging is an application contribution; the host owns credentials and its lifetime. */
export function createDingtalkPlugin(capture?: CaptureMessagingInstallation) {
  return {
    ...createCredentialBackedChannelPlugin(
      'dingtalk',
      (credentials) => createDingtalkChannelAdapter({ credentials }),
      capture
    ),
    name: '@keeco/plugins/dingtalk'
  };
}
