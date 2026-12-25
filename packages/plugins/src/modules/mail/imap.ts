import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  ConnectorEffectUnknownError,
  ConnectorInvokeError,
  resolvePublicAddress
} from '@keeco/connections';
import { ImapFlow, type FetchMessageObject, type MessageAddressObject } from 'imapflow';
import { composeDraft, readMime, sourceLimit } from './mime.js';

export interface MailLogin {
  email: string;
  host: string;
  password: string;
}

interface MessageRef {
  uid: number;
  uidValidity: string;
}

export type MailRequest =
  | { kind: 'verify' }
  | { kind: 'list'; limit: number; beforeUid?: number; unreadOnly?: boolean }
  | ({ kind: 'read' } & MessageRef)
  | {
      kind: 'draft';
      to: string[];
      cc?: string[];
      subject: string;
      text: string;
      replyTo?: MessageRef;
    };

export class MailError extends ConnectorInvokeError {}

async function mailboxClient(login: MailLogin) {
  if (isIP(login.host) || !login.host.includes('.'))
    throw new MailError('mail_host_invalid', '请填写邮箱服务商的 IMAP 公网域名。');
  const address = await resolvePublicAddress(login.host, (host) =>
    lookup(host, { all: true, order: 'ipv4first' })
  ).catch(() => {
    throw new MailError('mail_host_unavailable', 'IMAP 域名无法解析为公网地址，请检查服务器设置。');
  });
  const client = new ImapFlow({
    host: address,
    port: 993,
    secure: true,
    servername: login.host,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: login.email, pass: login.password },
    clientInfo: { name: 'KeeCo', vendor: 'KeeCo', version: '1.0', os: false, 'support-url': false },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    maxLiteralSize: sourceLimit + 1,
    maxResponseSize: sourceLimit + 256 * 1024
  });
  client.on('error', () => client.close());
  return client;
}

async function draftFolder(client: ImapFlow) {
  const folders = await client.list();
  const drafts = folders.filter((row) => {
    if (!row.listed || row.flags.has('\\Noselect') || row.path.toUpperCase() === 'INBOX')
      return false;
    if (row.flags.has('\\Drafts')) return true;
    if (row.specialUse !== '\\Drafts') return false;
    // A name match in a shared or archived subtree can point at someone else's drafts.
    return (
      row.specialUseSource !== 'name' || !row.parentPath || row.parentPath.toUpperCase() === 'INBOX'
    );
  });
  return drafts.length === 1 ? drafts[0]!.path : null;
}

function addresses(values: MessageAddressObject[] = []) {
  return values.slice(0, 32).flatMap(({ address }) => (address ? [address.slice(0, 320)] : []));
}

const metadata = { uid: true, flags: true, envelope: true, internalDate: true, size: true };

function describeMessage(message: FetchMessageObject) {
  const envelope = message.envelope;
  const date = envelope?.date ?? message.internalDate;
  return {
    uid: message.uid,
    subject: envelope?.subject?.slice(0, 1000) ?? '',
    from: addresses(envelope?.from),
    to: addresses(envelope?.to),
    cc: addresses(envelope?.cc),
    replyTo: addresses(envelope?.replyTo),
    date: date ? new Date(date).toJSON() : null,
    unread: !message.flags?.has('\\Seen'),
    size: message.size ?? null
  };
}

async function listInbox(client: ImapFlow, request: Extract<MailRequest, { kind: 'list' }>) {
  const { limit, beforeUid, unreadOnly } = request;
  const matches =
    beforeUid === 1
      ? []
      : await client.search(
          {
            deleted: false,
            ...(unreadOnly ? { seen: false } : {}),
            ...(beforeUid ? { uid: '1:' + (beforeUid - 1) } : {})
          },
          { uid: true }
        );
  if (!matches) throw new MailError('mail_list_failed', '无法查询收件箱，请检查 IMAP 访问权限。');
  const uids = matches.sort((a, b) => b - a).slice(0, limit);
  const messages = uids.length ? await client.fetchAll(uids, metadata, { uid: true }) : [];
  return {
    items: messages
      .filter((m) => uids.includes(m.uid))
      .sort((a, b) => b.uid - a.uid)
      .map(describeMessage),
    nextBeforeUid: matches.length > limit ? uids.at(-1) : null
  };
}

async function fetchMessage(client: ImapFlow, ref: MessageRef, withBody: boolean) {
  const message = await client.fetchOne(
    ref.uid,
    withBody
      ? { ...metadata, source: { start: 0, maxLength: sourceLimit + 1 } }
      : { envelope: true },
    { uid: true }
  );
  if (!message || message.uid !== ref.uid)
    throw new MailError('mail_message_missing', '邮件已移动或删除，请重新获取收件箱列表。');
  return message;
}

export async function runMailbox(
  login: MailLogin,
  request: MailRequest,
  signal: AbortSignal | undefined,
  revalidate: () => Promise<void>,
  markEffectStarted: () => void
): Promise<Record<string, unknown>> {
  const deadline = AbortSignal.timeout(25_000);
  const live = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const { email } = login;
  let client: ImapFlow | undefined;
  let writing = false;
  let checking = false;
  const authorize = async () => {
    live.throwIfAborted();
    checking = true;
    await revalidate();
    checking = false;
    live.throwIfAborted();
  };
  const execute = async () => {
    live.throwIfAborted();
    client = await mailboxClient(login);
    await authorize();
    await client.connect();
    await authorize();
    let uidValidity: string | undefined;
    if (request.kind !== 'draft' || request.replyTo) {
      const inbox = await client.mailboxOpen('INBOX', { readOnly: true });
      uidValidity = inbox.uidValidity?.toString();
      if (!uidValidity || uidValidity === '0')
        throw new MailError('mail_uid_missing', '服务商没有返回有效的收件箱标识，无法定位邮件。');
      const ref =
        request.kind === 'read' ? request : request.kind === 'draft' ? request.replyTo : null;
      if (ref && ref.uidValidity !== uidValidity)
        throw new MailError('mail_inbox_changed', '收件箱已重建，请重新获取邮件列表。');
      await authorize();
    }
    switch (request.kind) {
      case 'verify':
        return { email, draftsAvailable: !!(await draftFolder(client)) };
      case 'list':
        return { email, uidValidity, ...(await listInbox(client, request)) };
      case 'read': {
        const message = await fetchMessage(client, request, true);
        if (!message.source) throw new MailError('mail_body_missing', '服务商没有返回邮件正文。');
        const body = await readMime(message.source, message.size ?? message.source.length).catch(
          () => {
            throw new MailError('mail_mime_invalid', '无法解析邮件正文，请在原邮箱中查看。');
          }
        );
        return { email, uidValidity, ...describeMessage(message), ...body };
      }
      case 'draft': {
        let parentId: string | undefined;
        if (request.replyTo) {
          const parent = await fetchMessage(client, request.replyTo, false);
          parentId = parent.envelope?.messageId;
          if (!parentId || !/^<[^<>\s\p{Cc}]{1,950}>$/u.test(parentId))
            throw new MailError(
              'mail_reply_invalid',
              '原邮件缺少有效的 Message-ID，请改为新建草稿。'
            );
        }
        const folder = await draftFolder(client);
        if (!folder)
          throw new MailError(
            'mail_drafts_missing',
            '无法确定服务商草稿箱，请检查 IMAP 文件夹设置。'
          );
        const mime = await composeDraft(email, request, parentId);
        await authorize();
        markEffectStarted();
        writing = true;
        const result = await client.append(folder, mime, ['\\Draft']);
        if (!result) throw new ConnectorEffectUnknownError();
        return {
          email,
          saved: true,
          sent: false,
          folder,
          uid: result.uid ?? null,
          uidValidity: result.uidValidity?.toString() ?? null
        };
      }
    }
  };
  let cancel: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(live.reason);
    live.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([execute(), cancelled]);
  } catch (error) {
    if (writing) throw new ConnectorEffectUnknownError();
    if (deadline.aborted)
      throw new MailError('mail_timeout', '读取邮箱超时，请检查网络或 IMAP 服务。');
    signal?.throwIfAborted();
    if (checking || error instanceof MailError) throw error;
    if (error instanceof Error && 'authenticationFailed' in error && error.authenticationFailed)
      throw new MailError(
        'mail_auth_failed',
        '邮箱验证失败，请开启 IMAP 并检查邮箱地址及客户端授权码。'
      );
    throw new MailError('mail_imap_failed', '无法访问邮箱，请检查 IMAP 域名、TLS 证书和访问权限。');
  } finally {
    live.removeEventListener('abort', cancel!);
    client?.close();
  }
}
