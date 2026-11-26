import { applicationTextField, type MessagingApplicationDefinition } from '@keeco/channels';
import { z } from 'zod';

export const wecomMessagingApplication = {
  id: 'wecom',
  title: '企业微信',
  packageName: '@keeco/plugins/wecom',
  entryId: 'keeco-channel-wecom',
  catalogKeys: ['wecom', 'wecom-channel'],
  requiredForAvailability: true,
  identity: 'enterprise',
  configuration: {
    fields: {
      appId: applicationTextField('应用 ID', '开放平台签发的应用标识。'),
      appSecret: applicationTextField('应用密钥', '由开放平台签发；不回显已有密钥。', true),
      verificationToken: applicationTextField(
        '回调校验 Token',
        '用于验证入站事件；不回显已有值。',
        true
      ),
      encryptKey: applicationTextField('回调加密密钥', '用于解密回调消息；不回显已有密钥。', true),
      agentId: z
        .number()
        .int()
        .min(1)
        .max(Number.MAX_SAFE_INTEGER)
        .meta({ title: '企业微信 Agent ID' })
    },
    required: ['appId', 'appSecret', 'verificationToken', 'encryptKey'],
    defaults: { groupMentions: false, timestampWindowSec: 0, agentId: 0 },
    validate(values, invalid) {
      if (!values['agentId']) throw invalid('企业微信必须填写 Agent ID。');
      if (values['encryptKey'] && !/^[A-Za-z0-9+/]{43}$/.test(String(values['encryptKey'])))
        throw invalid('回调加密密钥必须是平台签发的 43 位 EncodingAESKey。');
    }
  },
  webhook: {},
  capabilities: {
    inbound: ['text', 'command'],
    outbound: ['text', 'markdown', 'genui', 'card'],
    genui: 'link-card',
    nativeActions: false,
    nativeCardFormats: [],
    updateCard: false
  },
  configured: (view) =>
    !!(view.appId.trim() && view.verificationToken.trim() && view.encryptKey.trim())
} satisfies MessagingApplicationDefinition;
