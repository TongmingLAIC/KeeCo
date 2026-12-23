import { z } from 'zod';
import { simpleParser, type AddressObject } from 'mailparser';
import { ConnectorInvokeError } from '@keeco/connections';
import type { CloudRead, CloudDraft, CloudPage } from './cloud.js';
import { loginSchema } from './inputs.js';
import { composeDraft, readMime } from './mime.js';

const me = 'https://gmail.googleapis.com/gmail/v1/users/me';
const header = z.object({ name: z.string(), value: z.string() });
const part = z.object({
  mimeType: z.string().default(''),
  filename: z.string().optional(),
  headers: z.array(header).optional(),
  body: z
    .object({
      data: z.string().optional(),
      size: z.int().nonnegative(),
      attachmentId: z.string().optional()
    })
    .optional(),
  get parts(): z.ZodOptional<z.ZodArray<typeof part>> {
    return z.array(part).optional();
  }
});
const id = z
  .string()
  .max(1024)
  .regex(/^[a-zA-Z0-9_-]+$/);
const metadata = z.object({
  id,
  threadId: id,
  labelIds: z.array(z.string()),
  internalDate: z.string().optional(),
  sizeEstimate: z.int().optional(),
  payload: part
});
const headers = ['Subject', 'To', 'From', 'Cc', 'Reply-To', 'Date', 'Message-ID'];

async function profile(read: CloudRead) {
  return (await read(me + '/profile', z.object({ emailAddress: loginSchema.shape.email })))
    .emailAddress;
}

async function message(read: CloudRead, messageId: string, body = false) {
  const url = new URL(me + '/messages/' + encodeURIComponent(messageId));
  url.searchParams.set('format', body ? 'full' : 'metadata');
  if (!body) for (const name of headers) url.searchParams.append('metadataHeaders', name);
  const row = await read(url, metadata);
  if (row.id !== messageId || !row.labelIds.includes('INBOX'))
    throw new ConnectorInvokeError(
      'mail_message_missing',
      '邮件已移动或删除，请重新获取收件箱列表。'
    );
  const lines = (row.payload.headers ?? [])
    .filter((h) => headers.some((name) => name.toLowerCase() === h.name.toLowerCase()))
    .map((h) => h.name + ': ' + h.value.replace(/[\r\n]+/g, ' '));
  const mail = await simpleParser(Buffer.from(lines.join('\r\n') + '\r\n\r\n'), {
    skipTextToHtml: true,
    skipImageLinks: true
  });
  const addresses = (values?: AddressObject | AddressObject[]) =>
    [values ?? []]
      .flat()
      .flatMap((v) => v.value)
      .slice(0, 32)
      .flatMap((v) => (v.address ? [v.address.slice(0, 320)] : []));
  return {
    threadId: row.threadId,
    parentId: mail.messageId,
    payload: row.payload,
    info: {
      messageId: row.id,
      subject: mail.subject?.slice(0, 1000) ?? '',
      from: addresses(mail.from),
      to: addresses(mail.to),
      cc: addresses(mail.cc),
      replyTo: addresses(mail.replyTo),
      unread: row.labelIds.includes('UNREAD'),
      size: row.sizeEstimate ?? null,
      date: (row.internalDate ? new Date(Number(row.internalDate)) : mail.date)?.toJSON() ?? null
    }
  };
}

async function list(read: CloudRead, { limit = 20, pageToken, unreadOnly }: CloudPage) {
  const url = new URL(me + '/messages');
  url.searchParams.set('maxResults', String(limit));
  url.searchParams.set('labelIds', 'INBOX');
  if (unreadOnly) url.searchParams.append('labelIds', 'UNREAD');
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  const page = await read(
    url,
    z.object({
      messages: z.array(z.object({ id })).default([]),
      nextPageToken: z.string().max(4096).optional()
    })
  );
  const items = [];
  // Gmail's list endpoint returns IDs only. Bound metadata request concurrency per mailbox.
  for (let offset = 0; offset < Math.min(page.messages.length, limit); offset += 5) {
    const batch = page.messages.slice(offset, Math.min(offset + 5, limit));
    const rows = await Promise.all(
      batch.map(async ({ id }) => {
        try {
          return (await message(read, id)).info;
        } catch (error) {
          if (error instanceof ConnectorInvokeError && error.code === 'mail_message_missing')
            return null;
          throw error;
        }
      })
    );
    items.push(...rows.filter((item) => item !== null && (!unreadOnly || item.unread)));
  }
  return { items, nextPageToken: page.nextPageToken ?? null };
}

async function readMessage(read: CloudRead, messageId: string) {
  const { info, payload } = await message(read, messageId, true);
  type Part = z.infer<typeof part>;
  const attachments: { name: string; contentType: string; size: number | null }[] = [];
  const bodies: Part[] = [];
  function visit(node: Part) {
    if (node.filename || node.body?.attachmentId || node.mimeType === 'message/rfc822') {
      if (attachments.length < 32)
        attachments.push({
          name: node.filename?.slice(0, 255) ?? '',
          contentType: node.mimeType,
          size: node.body?.size ?? null
        });
    } else if (node.parts?.length) node.parts.forEach(visit);
    else if (node.body?.data && (node.mimeType === 'text/plain' || node.mimeType === 'text/html'))
      bodies.push(node);
  }
  visit(payload);
  const selected = bodies.find((p) => p.mimeType === 'text/plain') ?? bodies[0];
  if (!selected?.body?.data) return { ...info, text: '', truncated: false, attachments };
  const contentType = selected.headers?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? '')?.[1] ?? 'utf-8';
  const source = Buffer.concat([
    Buffer.from('Content-Type: ' + selected.mimeType + '; charset=' + charset + '\r\n\r\n'),
    Buffer.from(selected.body.data, 'base64url')
  ]);
  return { ...info, ...(await readMime(source, source.length)), attachments };
}

async function draft(read: CloudRead, data: CloudDraft) {
  const { email, replyTo, ...fields } = data;
  const parent = replyTo ? await message(read, replyTo.messageId) : null;
  if (parent) {
    if (!parent.parentId || !/^<[^<>\s\p{Cc}]{1,950}>$/u.test(parent.parentId))
      throw new ConnectorInvokeError(
        'mail_reply_invalid',
        '原邮件缺少有效的 Message-ID，请改为新建草稿。'
      );
    const subject = (s: string) => s.replace(/^(?:(?:re|回复)\s*[:：]\s*)+/iu, '').trim();
    if (subject(fields.subject) !== subject(parent.info.subject))
      throw new ConnectorInvokeError(
        'mail_reply_subject',
        '回复时请保留原邮件主题，修改主题请改为新建草稿。'
      );
  }
  const mime = await composeDraft(
    email,
    {
      kind: 'draft',
      to: fields.to,
      subject: fields.subject,
      text: fields.text,
      ...(fields.cc && { cc: fields.cc })
    },
    parent?.parentId
  );
  return {
    url: me + '/drafts',
    body: {
      message: { raw: mime.toString('base64url'), ...(parent && { threadId: parent.threadId }) }
    }
  };
}
export const gmail = { profile, list, read: readMessage, draft };
