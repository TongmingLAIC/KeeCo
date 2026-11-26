import { applicationTextField, type MessagingApplicationDefinition } from '@keeco/channels';

export const wechatMessagingApplication = {
  id: 'wechat',
  title: '微信',
  packageName: '@keeco/plugins/wechat',
  entryId: 'keeco-channel-wechat',
  catalogKeys: ['wechat', 'wechat-channel'],
  requiredForAvailability: true,
  identity: 'binding-code',
  configuration: {
    fields: {
      appId: applicationTextField('应用 ID', '开放平台签发的应用标识。'),
      appSecret: applicationTextField('应用密钥', '由开放平台签发；不回显已有密钥。', true),
      verificationToken: applicationTextField(
        '回调校验 Token',
        '用于验证入站事件；不回显已有值。',
        true
      ),
      encryptKey: applicationTextField('回调加密密钥', '用于解密回调消息；不回显已有密钥。', true)
    },
    required: ['appId', 'appSecret'],
    defaults: { groupMentions: false, timestampWindowSec: 0, agentId: 0 },
    validate(values, invalid) {
      if (values['encryptKey'] && !/^[A-Za-z0-9+/]{43}$/.test(String(values['encryptKey'])))
        throw invalid('回调加密密钥必须是平台签发的 43 位 EncodingAESKey。');
      if (values['encryptKey'] && !values['verificationToken'])
        throw invalid('微信加密回调需要同时填写校验 Token。');
    }
  },
  webhook: {},
  capabilities: {
    inbound: ['text', 'command'],
    outbound: ['text', 'markdown', 'genui', 'card'],
    genui: 'text-link',
    nativeActions: false,
    nativeCardFormats: [],
    updateCard: false
  },
  configured: (view) => !!view.appId.trim()
} satisfies MessagingApplicationDefinition;
