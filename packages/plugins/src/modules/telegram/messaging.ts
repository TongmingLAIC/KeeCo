import { applicationTextField, type MessagingApplicationDefinition } from '@keeco/channels';
import { z } from 'zod';
import { telegramAccountId } from './account.js';

export const telegramMessagingApplication = {
  id: 'telegram',
  title: 'Telegram',
  packageName: '@keeco/plugins/telegram',
  entryId: 'keeco-channel-telegram',
  catalogKeys: ['telegram', 'telegram-channel'],
  requiredForAvailability: true,
  identity: 'binding-code',
  configuration: {
    fields: {
      appId: applicationTextField('Bot Token', '从 BotFather 获取；只写入宿主凭据库。', true),
      verificationToken: applicationTextField(
        'Webhook 校验密钥',
        '与 setWebhook 的 secret_token 一致，使用 1–256 位字母、数字、下划线或连字符。',
        true
      ),
      botOpenId: applicationTextField('机器人用户名', '群聊提及时使用的用户名，可省略 @。'),
      groupMentions: z.boolean().meta({ title: '响应群聊中的提及' })
    },
    required: ['appId', 'verificationToken'],
    defaults: { groupMentions: false, timestampWindowSec: 0, agentId: 0 },
    validate(values, invalid) {
      try {
        telegramAccountId(String(values['appId']));
      } catch {
        throw invalid('请填写有效的 Bot Token。');
      }
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(String(values['verificationToken'])))
        throw invalid('Webhook 校验密钥格式不正确。');
      if (values['groupMentions'] && !/^@?[A-Za-z0-9_]+$/.test(String(values['botOpenId'] ?? '')))
        throw invalid('启用群聊提及前请填写机器人用户名。');
    }
  },
  webhook: { signatureHeader: 'x-telegram-bot-api-secret-token', rejectDuplicateSignature: true },
  capabilities: {
    inbound: ['text', 'command'],
    outbound: ['text', 'markdown', 'genui', 'card'],
    genui: 'link-button',
    nativeActions: false,
    nativeCardFormats: [],
    updateCard: false
  },
  configured: (view) => {
    try {
      return (
        !!telegramAccountId(view.appId) && /^[A-Za-z0-9_-]{1,256}$/.test(view.verificationToken)
      );
    } catch {
      return false;
    }
  }
} satisfies MessagingApplicationDefinition;
