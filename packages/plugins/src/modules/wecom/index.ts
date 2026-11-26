import {
  createCredentialBackedChannelPlugin,
  type CaptureMessagingInstallation
} from '@keeco/channels';
import { createWecomChannelAdapter } from './channels.js';
export { wecomMessagingApplication } from './messaging.js';
export * from './channels.js';

/** Messaging is an application contribution; the host owns credentials and its lifetime. */
export function createWecomPlugin(capture?: CaptureMessagingInstallation) {
  return {
    ...createCredentialBackedChannelPlugin(
      'wecom',
      (credentials) => createWecomChannelAdapter({ credentials }),
      capture
    ),
    name: '@keeco/plugins/wecom'
  };
}
