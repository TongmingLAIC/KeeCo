import { applicationTextField, type MessagingApplicationDefinition } from '@keeco/channels';
import { z } from 'zod';

export const feishuMessagingApplication = {
  id: 'feishu',
  title: '飞书',
  packageName: '@keeco/plugins/feishu',
  entryId: 'keeco-feishu',
  catalogKeys: ['feishu', 'feishu-channel'],
  requiredForAvailability: false,
  identity: 'enterprise-client',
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
      botOpenId: applicationTextField('机器人标识', '应用机器人的平台标识。'),
      groupMentions: z.boolean().meta({ title: '响应群聊中的提及' }),
      timestampWindowSec: z.number().int().min(0).max(86400).meta({ title: '签名时间窗口（秒）' })
    },
    required: ['appId', 'appSecret'],
    defaults: { groupMentions: false, timestampWindowSec: 0, agentId: 0 },
    validate(values, invalid) {
      if (!values['verificationToken'] && !values['encryptKey'])
        throw invalid('请填写回调校验 Token 或回调加密密钥。');
      if (values['groupMentions'] && !values['botOpenId'])
        throw invalid('启用群聊提及前请填写机器人 Open ID。');
    }
  },
  webhook: {
    signatureHeader: 'x-lark-signature',
    timestampHeader: 'x-lark-request-timestamp',
    nonceHeader: 'x-lark-request-nonce'
  },
  capabilities: {
    inbound: ['text', 'command'],
    outbound: ['text', 'markdown', 'genui', 'card'],
    genui: 'link-card',
    nativeActions: false,
    nativeCardFormats: ['feishu-card-2.0'],
    updateCard: true
  },
  configured: (view) =>
    !!(view.appId.trim() && (view.verificationToken.trim() || view.encryptKey.trim()))
} satisfies MessagingApplicationDefinition;
