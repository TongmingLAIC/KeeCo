import { applicationTextField, type MessagingApplicationDefinition } from '@keeco/channels';

export const dingtalkMessagingApplication = {
  id: 'dingtalk',
  title: '钉钉',
  packageName: '@keeco/plugins/dingtalk',
  entryId: 'keeco-channel-dingtalk',
  catalogKeys: ['dingtalk', 'dingtalk-channel'],
  requiredForAvailability: true,
  identity: 'enterprise',
  configuration: {
    fields: {
      appId: applicationTextField('应用 ID', '开放平台签发的应用标识。'),
      appSecret: applicationTextField('应用密钥', '由开放平台签发；不回显已有密钥。', true),
      botOpenId: applicationTextField('机器人标识', '应用机器人的平台标识。')
    },
    required: ['appId', 'appSecret', 'botOpenId'],
    defaults: { groupMentions: false, timestampWindowSec: 0, agentId: 0 }
  },
  webhook: { signatureHeader: 'sign', timestampHeader: 'timestamp' },
  capabilities: {
    inbound: ['text', 'command'],
    outbound: ['text', 'markdown', 'genui', 'card'],
    genui: 'text-link',
    nativeActions: false,
    nativeCardFormats: [],
    updateCard: false
  },
  configured: (view) => !!(view.appId.trim() && view.appSecret.trim() && view.botOpenId.trim())
} satisfies MessagingApplicationDefinition;
