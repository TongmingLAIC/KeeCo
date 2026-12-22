import { z } from 'zod';
import type { ChannelContent, ChannelInteraction } from '@keeco/channels';
import { validateFeishuCardV2 } from './card.js';

const button = z.object({
  header: z.object({
    event_id: z.string().min(1).max(256),
    app_id: z.string().min(1).max(256),
    tenant_key: z.string().min(1).max(256)
  }),
  event: z.object({
    operator: z.object({
      open_id: z.string().regex(/^ou_[\w-]{1,100}$/),
      tenant_key: z.string().min(1)
    }),
    action: z.object({
      tag: z.literal('button'),
      value: z.strictObject({ action: z.literal('keeco.knowledge.confirm'), request: z.uuidv7() })
    }),
    context: z.object({
      open_message_id: z.string().regex(/^om_[\w-]{1,128}$/),
      open_chat_id: z.string().regex(/^oc_[\w-]{1,100}$/)
    })
  })
});

export function knowledgeConfirmation(
  envelope: unknown,
  occurredAt: number
): ChannelInteraction | null {
  const parsed = button.safeParse(envelope);
  if (!parsed.success) return null;
  const { header, event } = parsed.data;
  if (event.operator.tenant_key !== header.tenant_key) return null;
  return {
    action: 'knowledge.confirm',
    value: event.action.value.request,
    messageId: event.context.open_message_id,
    accountId: header.app_id,
    providerTenantId: header.tenant_key,
    providerUserId: event.operator.open_id,
    providerConversation: event.context.open_chat_id,
    providerEventId: header.event_id,
    occurredAt
  };
}

export function knowledgeCommand(text: string) {
  const match = /^(?:\/kb(?:\s+(on|off|save))?|(#入库))(?:\s+([\s\S]+))?$/.exec(text.trim());
  if (!match) return null;
  const value = match[3]?.trim() ?? '';
  if (match[1] === 'off' && !value) return { action: 'knowledge.off', value };
  if (match[1] === 'on' && value && value.length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(value))
    return { action: 'knowledge.on', value };
  if ((match[1] === 'save' || match[2]) && value && value.length <= 32_768 && !value.includes('\0'))
    return { action: 'knowledge.save', value };
  return { action: 'knowledge.help', value: '' };
}

export function knowledgeConsentCard(name: string, request: string): ChannelContent {
  const summary =
    '确认后，仅收录你在此私聊中以「#入库 」或「/kb save 」开头的纯文本。不会收录一般对话、群消息或附件。发送 /kb off 随时关闭。';
  return {
    type: 'card',
    format: 'feishu-card-2.0',
    fallbackText: '请在飞书卡片中确认个人知识库收录设置。',
    card: validateFeishuCardV2({
      schema: '2.0',
      config: { update_multi: true },
      header: {
        title: { tag: 'plain_text', content: '收录到个人知识库「' + name + '」' },
        template: 'blue'
      },
      body: {
        elements: [
          { tag: 'markdown', content: summary },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '确认启用（10 分钟内有效）' },
            type: 'primary',
            behaviors: [{ type: 'callback', value: { action: 'keeco.knowledge.confirm', request } }]
          }
        ]
      }
    })
  };
}
