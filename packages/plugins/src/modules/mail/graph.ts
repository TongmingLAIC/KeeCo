import { z } from 'zod';
import { ConnectorInvokeError } from '@keeco/connections';
import type { CloudRead, CloudDraft, CloudPage } from './cloud.js';
import { readMime } from './mime.js';

const me = 'https://graph.microsoft.com/v1.0/me';
const inbox = me + '/mailFolders/inbox/messages';
const fields = 'id,subject,from,toRecipients,ccRecipients,replyTo,receivedDateTime,isRead';
const recipient = z.object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() });
const summary = z.object({
  id: z.string().min(1).max(1024),
  subject: z.string().nullish(),
  from: recipient.nullish(),
  toRecipients: z.array(recipient).nullish(),
  ccRecipients: z.array(recipient).nullish(),
  replyTo: z.array(recipient).nullish(),
  receivedDateTime: z.string().nullish(),
  isRead: z.boolean()
});
const details = summary.extend({
  body: z.object({ contentType: z.string(), content: z.string() }),
  attachments: z
    .array(
      z.object({
        name: z.string().nullish(),
        contentType: z.string().nullish(),
        size: z.int().nonnegative().nullish()
      })
    )
    .optional()
});

function describe(row: z.infer<typeof summary>) {
  const addresses = (items?: z.infer<typeof recipient>[] | null) =>
    items
      ?.slice(0, 32)
      .flatMap((item) =>
        item.emailAddress?.address ? [item.emailAddress.address.slice(0, 320)] : []
      ) ?? [];
  return {
    messageId: row.id,
    subject: row.subject?.slice(0, 1000) ?? '',
    date: row.receivedDateTime ?? null,
    unread: !row.isRead,
    from: addresses(row.from ? [row.from] : []),
    to: addresses(row.toRecipients),
    cc: addresses(row.ccRecipients),
    replyTo: addresses(row.replyTo)
  };
}

// Keep the opaque continuation exactly as supplied, but never let it change the endpoint or projection.
function continuation(url: URL, expected: URL) {
  const wrong = () =>
    new ConnectorInvokeError('mail_page_invalid', '邮箱分页已失效，请重新获取列表。');
  if (
    url.origin !== expected.origin ||
    url.pathname.toLowerCase() !== expected.pathname.toLowerCase() ||
    url.username ||
    url.password ||
    url.hash ||
    url.search.length > 3072
  )
    throw wrong();
  let cursor = false;
  for (const [key, value] of url.searchParams) {
    if (url.searchParams.getAll(key).length !== 1) throw wrong();
    if (key === '$skip' || key === '$skiptoken') {
      cursor = true;
      continue;
    }
    if (value !== expected.searchParams.get(key)) throw wrong();
  }
  if (!cursor) throw wrong();
  return url.search;
}

async function list(read: CloudRead, { limit = 20, pageToken, unreadOnly }: CloudPage) {
  const url = new URL(inbox);
  url.searchParams.set('$select', fields);
  url.searchParams.set('$top', String(limit));
  url.searchParams.set('$orderby', 'receivedDateTime desc');
  if (unreadOnly)
    url.searchParams.set('$filter', 'receivedDateTime ge 0001-01-01T00:00:00Z and isRead eq false');
  if (pageToken) {
    const query = Buffer.from(pageToken, 'base64url').toString('utf8');
    const next = new URL(inbox);
    next.search = query;
    continuation(next, url);
    for (const key of ['$skip', '$skiptoken']) {
      const value = next.searchParams.get(key);
      if (value) url.searchParams.set(key, value);
    }
  }
  const result = await read(
    url,
    z.object({ value: z.array(summary), '@odata.nextLink': z.string().optional() })
  );
  const next = result['@odata.nextLink'];
  return {
    items: result.value.slice(0, limit).map(describe),
    nextPageToken: next ? Buffer.from(continuation(new URL(next), url)).toString('base64url') : null
  };
}

async function readMessage(read: CloudRead, id: string) {
  const url = new URL(inbox + '/' + encodeURIComponent(id));
  url.searchParams.set('$select', fields + ',body');
  url.searchParams.set('$expand', 'attachments($select=name,contentType,size)');
  const row = await read(url, details, { Prefer: 'outlook.body-content-type="text"' });
  if (row.id !== id)
    throw new ConnectorInvokeError(
      'mail_message_missing',
      '邮件已移动或删除，请重新获取收件箱列表。'
    );
  const contentType = row.body.contentType.toLowerCase() === 'html' ? 'text/html' : 'text/plain';
  const source = Buffer.from(
    'Content-Type: ' + contentType + '; charset=utf-8\r\n\r\n' + row.body.content
  );
  const body = await readMime(source, source.length);
  return {
    ...describe(row),
    ...body,
    attachments:
      row.attachments?.slice(0, 32).map((attachment) => ({
        name: attachment.name?.slice(0, 255) ?? '',
        contentType: attachment.contentType ?? '',
        size: attachment.size ?? null
      })) ?? []
  };
}

function draft(_read: CloudRead, data: CloudDraft) {
  const recipient = (address: string) => ({ emailAddress: { address } });
  const message = {
    subject: data.subject,
    body: { contentType: 'Text', content: data.text },
    toRecipients: data.to.map(recipient),
    ccRecipients: (data.cc ?? []).map(recipient)
  };
  return data.replyTo
    ? {
        url: inbox + '/' + encodeURIComponent(data.replyTo.messageId) + '/createReply',
        body: { message }
      }
    : { url: me + '/messages', body: message };
}

export const graph = { list, read: readMessage, draft };
