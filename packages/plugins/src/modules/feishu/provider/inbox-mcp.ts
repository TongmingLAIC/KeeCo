import { z } from 'zod';
import type { RegisterFeishuOfficeTool } from './office-mcp.js';

const userId = z.string().regex(/^ou_[\w-]{1,100}$/);
const chatId = z.string().regex(/^oc_[\w-]{1,100}$/);
const messageId = z.string().regex(/^om_[\w-]{1,128}$/);
const pageToken = z.string().min(1).max(4096).optional();
const paging = (limit: number) => ({
  page_token: pageToken,
  page_size: z.int().min(1).max(limit).optional()
});
const page = <T extends z.ZodType>(item: T) =>
  z
    .object({
      items: z.array(item),
      has_more: z.boolean(),
      page_token: z.string().optional()
    })
    .refine((value) => !value.has_more || !!value.page_token);
const timestamp = z
  .string()
  .regex(/^\d{1,10}$/)
  .optional()
  .describe('Unix 秒级时间戳。');
const times = { start_time: timestamp, end_time: timestamp };
const validTimes = ({
  start_time,
  end_time
}: {
  start_time?: string | undefined;
  end_time?: string | undefined;
}) => !start_time || !end_time || Number(start_time) < Number(end_time);

const message = z
  .object({
    message_id: messageId,
    msg_type: z.string(),
    chat_id: z.string().optional(),
    create_time: z.string().optional(),
    thread_id: z.string().optional(),
    root_id: z.string().optional(),
    parent_id: z.string().optional(),
    deleted: z.boolean().optional(),
    updated: z.boolean().optional(),
    sender: z.object({ id: z.string().optional(), sender_type: z.string().optional() }).optional(),
    body: z.object({ content: z.string().optional() }).optional()
  })
  .transform(({ body, ...item }) => (item.deleted || !body ? item : { ...item, body }));
const search = z
  .strictObject({
    query: z.string().trim().min(1).max(1000),
    chat_ids: z.array(chatId).min(1).max(100).optional(),
    from_ids: z.array(userId).min(1).max(100).optional(),
    at_chatter_ids: z.array(userId).min(1).max(100).optional(),
    message_type: z.enum(['file', 'image', 'media']).optional(),
    from_type: z.enum(['bot', 'user']).optional(),
    chat_type: z.enum(['group_chat', 'p2p_chat']).optional(),
    ...times
  })
  .refine(validTimes);
const history = z
  .strictObject({
    container_id_type: z.enum(['chat', 'thread']),
    container_id: z.string().regex(/^(oc|omt)_[\w-]{1,100}$/),
    sort_type: z.enum(['ByCreateTimeAsc', 'ByCreateTimeDesc']).optional(),
    ...times,
    ...paging(50)
  })
  .refine((params) =>
    params.container_id_type === 'chat'
      ? params.container_id.startsWith('oc_') && validTimes(params)
      : params.container_id.startsWith('omt_') && !params.start_time && !params.end_time
  );
const send = z
  .strictObject({
    params: z.strictObject({ receive_id_type: z.enum(['open_id', 'chat_id']) }),
    data: z.strictObject({
      receive_id: z.union([userId, chatId]),
      text: z
        .string()
        .min(1)
        .max(20000)
        .regex(/\S/)
        .refine((text) => !/<\s*\/?\s*[a-z][^>]*>/i.test(text))
        .describe('纯文本，不支持 @ 标签、卡片或富文本。')
    })
  })
  .refine(({ params, data }) =>
    data.receive_id.startsWith(params.receive_id_type === 'open_id' ? 'ou_' : 'oc_')
  );

function registerMessages(register: RegisterFeishuOfficeTool, requestId: () => string) {
  register(
    'search.v2.message.create',
    '在本人可见的消息中搜索关键词，返回消息 ID。使用 im.v1.message.get 读取内容。',
    z.strictObject({ data: search, params: z.strictObject(paging(100)).optional() }),
    ({ data, params }) => ({
      method: 'POST',
      path: 'search/v2/message',
      params: { ...params, user_id_type: 'open_id' },
      data,
      read: (raw) => page(messageId).parse(raw)
    })
  );
  register(
    'im.v1.message.get',
    '按消息 ID 获取本人有权查看的单聊或群聊消息。',
    z.strictObject({ path: z.strictObject({ message_id: messageId }) }),
    ({ path }) => ({
      method: 'GET',
      path: 'im/v1/messages/' + path.message_id,
      params: { user_id_type: 'open_id' },
      read: (raw) =>
        z
          .object({ items: z.array(message) })
          .refine(({ items }) => items.some((item) => item.message_id === path.message_id))
          .parse(raw)
    })
  );
  register(
    'im.v1.message.list',
    '分页查询本人可见的会话或话题。会话使用 oc_ 开头的 ID，可按时间过滤。话题使用 omt_ 开头的 ID。',
    z.strictObject({ params: history }),
    ({ params }) => ({
      method: 'GET',
      path: 'im/v1/messages',
      params,
      read: (raw) => page(message).parse(raw)
    })
  );
  register(
    'im.v1.message.create',
    '以当前用户身份向一个用户或会话发送一条纯文本消息。确认收件人和正文后使用。',
    send,
    ({ params, data }) => ({
      method: 'POST',
      path: 'im/v1/messages',
      params,
      data: {
        receive_id: data.receive_id,
        msg_type: 'text',
        content: JSON.stringify({ text: data.text }),
        uuid: requestId()
      },
      read: (raw) =>
        z
          .object({
            message_id: messageId,
            chat_id:
              params.receive_id_type === 'chat_id' ? z.literal(data.receive_id) : chatId.optional(),
            create_time: z.string().optional(),
            msg_type: z.literal('text').optional()
          })
          .parse(raw)
    })
  );
}

const mailbox = 'mail/v1/user_mailboxes/me';
const mailId = z
  .string()
  .max(1024)
  .regex(/^[\w+-]+={0,2}$/)
  .refine((id) => !['get_by_card', 'send'].includes(id));
const folder = z.object({
  id: z.string().min(1),
  name: z.string(),
  parent_folder_id: z.string().optional(),
  folder_type: z.int().optional(),
  unread_message_count: z.int().optional(),
  unread_thread_count: z.int().optional()
});
const address = z.object({ mail_address: z.string(), name: z.string().optional() });
const bodyText = z
  .string()
  .regex(/^[\w-]*={0,2}$/)
  .refine((value) => value.replace(/=+$/, '').length % 4 !== 1)
  .transform((value) =>
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64url'))
  );
const mail = z.object({
  subject: z.string().optional(),
  head_from: address.optional(),
  to: z.array(address).optional(),
  cc: z.array(address).optional(),
  internal_date: z.string().optional(),
  message_state: z.int().optional(),
  thread_id: z.string().optional(),
  folder_id: z.string().optional(),
  body_plain_text: bodyText.optional(),
  body_preview: bodyText.optional(),
  security_level: z
    .object({
      is_risk: z.boolean(),
      risk_banner_level: z.string().optional(),
      risk_banner_reason: z.string().optional()
    })
    .optional()
});

export function registerFeishuInboxMcpTools(
  register: RegisterFeishuOfficeTool,
  requestId: () => string
) {
  registerMessages(register, requestId);
  register(
    'mail.v1.userMailboxFolder.list',
    '列出当前授权邮箱的文件夹和未读数量。folder_type 为 1 时查询系统文件夹，为 2 时查询用户文件夹。',
    z.strictObject({
      params: z.strictObject({ folder_type: z.int().min(1).max(2).optional() }).optional()
    }),
    ({ params }) => ({
      method: 'GET',
      path: mailbox + '/folders',
      params: { ...params },
      read: (raw) => z.object({ items: z.array(folder) }).parse(raw)
    })
  );
  register(
    'mail.v1.userMailboxMessage.list',
    '分页列出本人邮箱中的邮件 ID，默认收件箱 INBOX。可通过 only_unread 查询未读邮件。',
    z.strictObject({
      params: z
        .strictObject({
          ...paging(20),
          folder_id: mailId.optional(),
          only_unread: z.boolean().optional()
        })
        .optional()
    }),
    ({ params }) => ({
      method: 'GET',
      path: mailbox + '/messages',
      params: { page_size: 20, folder_id: 'INBOX', ...params },
      read: (raw) => page(mailId).parse(raw)
    })
  );
  register(
    'mail.v1.userMailboxMessage.get',
    '读取本人邮箱中的指定邮件，正文返回解码后的纯文本。message_id 使用列出邮件返回的 ID。',
    z.strictObject({ path: z.strictObject({ message_id: mailId }) }),
    ({ path }) => ({
      method: 'GET',
      path: mailbox + '/messages/' + encodeURIComponent(path.message_id),
      params: { format: 'plain_text_full' },
      read: (raw) =>
        z.object({ message: mail.extend({ message_id: z.literal(path.message_id) }) }).parse(raw)
    })
  );
}
