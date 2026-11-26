import {
  createCredentialBackedChannelPlugin,
  type CaptureMessagingInstallation
} from '@keeco/channels';
import { createWechatChannelAdapter } from './channels.js';
export { wechatMessagingApplication } from './messaging.js';
export * from './channels.js';

/** Messaging is an application contribution; the host owns credentials and its lifetime. */
export function createWechatPlugin(capture?: CaptureMessagingInstallation) {
  return {
    ...createCredentialBackedChannelPlugin(
      'wechat',
      (credentials) => createWechatChannelAdapter({ credentials }),
      capture
    ),
    name: '@keeco/plugins/wechat'
  };
}
