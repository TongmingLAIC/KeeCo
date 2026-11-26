import { canonicalTelegramAccount } from '../modules/telegram/account.js';
import { createWecomPlugin } from '../modules/wecom/index.js';
import { createWechatPlugin } from '../modules/wechat/index.js';
import { createDingtalkPlugin } from '../modules/dingtalk/index.js';
import { createTelegramPlugin } from '../modules/telegram/index.js';
import { feishuMessagingApplication } from '../modules/feishu/messaging.js';
import { wecomMessagingApplication } from '../modules/wecom/messaging.js';
import { wechatMessagingApplication } from '../modules/wechat/messaging.js';
import { dingtalkMessagingApplication } from '../modules/dingtalk/messaging.js';
import { telegramMessagingApplication } from '../modules/telegram/messaging.js';
import {
  messagingConfigurationView,
  mergeMessagingConfiguration,
  messagingConfigurationVersion,
  type CaptureMessagingInstallation,
  type MessagingApplicationDefinition
} from '@keeco/channels';
export const messagingApplications: readonly MessagingApplicationDefinition[] = [
  feishuMessagingApplication,
  wecomMessagingApplication,
  wechatMessagingApplication,
  dingtalkMessagingApplication,
  telegramMessagingApplication
];
export const messagingApplicationByKey = (key: string) =>
  messagingApplications.find((application) => application.catalogKeys.includes(key));
export const messagingApplicationById = (id: string) =>
  messagingApplications.find((application) => application.id === id);
export const channelProvider = (key: string) => messagingApplicationByKey(key)?.id;
export const channelConfigurationVersion = messagingConfigurationVersion;
export function publicChannel(provider: string, payload: unknown, writable: boolean) {
  const application = messagingApplicationById(provider);
  if (!application) throw new Error('Unknown messaging application');
  return messagingConfigurationView(application, payload, writable);
}
export function mergeChannel(
  provider: string,
  current: unknown,
  values: Record<string, unknown>,
  invalid: (message: string) => Error
) {
  const application = messagingApplicationById(provider);
  if (!application) throw invalid('应用未注册。');
  return mergeMessagingConfiguration(application, current, values, invalid);
}

export function createMessagingApplicationRegistrations(capture?: CaptureMessagingInstallation) {
  return [
    { name: '@keeco/plugins/wecom', plugin: createWecomPlugin(capture) },
    { name: '@keeco/plugins/wechat', plugin: createWechatPlugin(capture) },
    { name: '@keeco/plugins/dingtalk', plugin: createDingtalkPlugin(capture) },
    { name: '@keeco/plugins/telegram', plugin: createTelegramPlugin(capture) }
  ];
}
export const messagingApplicationIds = messagingApplications.map((application) => application.id);

export const messagingIdentityPolicy = (provider: string) =>
  messagingApplicationById(provider)?.identity ?? null;

export const messagingAccountMigrations = [
  { provider: telegramMessagingApplication.id, canonicalize: canonicalTelegramAccount }
] as const;
