import { z } from 'zod';

const address = z
  .email()
  .max(254)
  .regex(/^[^\s<>]+$/);
const uid = z.int().positive().max(4294967295);

export const loginSchema = z.strictObject({
  email: address,
  host: z.hostname().max(253).toLowerCase(),
  password: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\p{Cc}]+$/u)
});

const reference = z.strictObject({
  mailbox: z.string().min(1).max(520).describe('原收件列表返回的 mailbox，须与当前邮箱一致。'),
  uidValidity: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .describe('原收件列表返回的 uidValidity。'),
  uid: uid.describe('原收件列表中的邮件 uid。')
});

export const inputs = {
  'list-inbox': z.strictObject({
    limit: z.int().min(1).max(50).optional().describe('默认 20 封。'),
    beforeUid: uid.optional().describe('获取更早的邮件时，使用上一页的 nextBeforeUid。'),
    unreadOnly: z.boolean().optional().describe('仅列出未读邮件。')
  }),
  'read-message': reference,
  'create-draft': z.strictObject({
    email: address.describe('保存草稿的邮箱地址，必须与选定的连接一致。'),
    to: z.array(address).max(50).describe('收件人地址。还未确定时传空数组。'),
    cc: z.array(address).max(50).optional(),
    subject: z
      .string()
      .max(300)
      .regex(/^[^\p{Cc}]*$/u),
    text: z.string().max(100000).regex(/\S/).describe('纯文本正文。'),
    replyTo: reference.optional().describe('回复时指定同一收件箱的原邮件，新邮件省略。')
  })
};
