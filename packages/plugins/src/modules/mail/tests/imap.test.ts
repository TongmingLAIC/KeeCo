import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { beforeEach, expect, it, vi } from 'vitest';
import { runMailbox, type MailRequest } from '../imap.js';

const { lookup, imap } = vi.hoisted(() => ({
  lookup: vi.fn(),
  imap: {
    on: vi.fn(),
    connect: vi.fn(),
    mailboxOpen: vi.fn(),
    list: vi.fn(),
    search: vi.fn(),
    fetchAll: vi.fn(),
    fetchOne: vi.fn(),
    append: vi.fn(),
    close: vi.fn()
  }
}));
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(
    class {
      constructor() {
        return imap;
      }
    }
  )
}));

const login = { email: 'user@example.org', password: 'local-fixture', host: 'imap.example.org' };
const ref = { uid: 17, uidValidity: '127' };
const draft = {
  kind: 'draft',
  to: ['reply@example.org'],
  subject: '答复',
  text: '草稿正文'
} satisfies MailRequest;
const check = vi.fn(async () => {});
const mark = vi.fn();
const run = (request: MailRequest, signal?: AbortSignal) =>
  runMailbox(login, request, signal, check, mark);

beforeEach(() => {
  vi.resetAllMocks();
  lookup.mockResolvedValue([{ address: '93.184.216.34' }]);
  imap.mailboxOpen.mockResolvedValue({ uidValidity: 127n });
  imap.list.mockResolvedValue([{ listed: true, path: '草稿箱', flags: new Set(['\\Drafts']) }]);
});

it('rejects mixed public/private DNS and pins a verified public endpoint for IMAPS', async () => {
  lookup.mockResolvedValueOnce([{ address: '93.184.216.34' }, { address: '::1' }]);
  await expect(run({ kind: 'verify' })).rejects.toMatchObject({ code: 'mail_host_unavailable' });
  expect(imap.connect).not.toHaveBeenCalled();
  await expect(run({ kind: 'verify' })).resolves.toMatchObject({ draftsAvailable: true });
  expect(ImapFlow).toHaveBeenCalledWith(
    expect.objectContaining({
      host: '93.184.216.34',
      port: 993,
      secure: true,
      servername: login.host,
      logger: false,
      tls: expect.objectContaining({ rejectUnauthorized: true })
    })
  );
});

it('pages by UID, selects INBOX read-only and rejects references from an old UID epoch', async () => {
  imap.search.mockResolvedValue([3, 10, 17]);
  imap.fetchAll.mockResolvedValue([{ uid: 10 }, { uid: 17 }]);
  const page = await run({ kind: 'list', limit: 2, beforeUid: 19, unreadOnly: true });
  expect(imap.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
  expect(imap.search).toHaveBeenCalledWith(
    { deleted: false, seen: false, uid: '1:18' },
    { uid: true }
  );
  expect(page).toMatchObject({
    items: [{ uid: 17 }, { uid: 10 }],
    nextBeforeUid: 10,
    uidValidity: '127'
  });
  await expect(run({ kind: 'read', uid: 17, uidValidity: '126' })).rejects.toMatchObject({
    code: 'mail_inbox_changed'
  });
  expect(imap.fetchOne).not.toHaveBeenCalled();
});

it('returns bounded text without raw HTML, even for an HTML-only message', async () => {
  const source = Buffer.from(
    'Content-Type: text/html; charset=utf-8\r\n\r\n<b>邮件</b>' + 'x'.repeat(34000)
  );
  imap.fetchOne.mockResolvedValue({ uid: ref.uid, flags: new Set(), source });
  const mail = await run({ kind: 'read', ...ref });
  expect(mail).toMatchObject({
    unread: true,
    truncated: true,
    text: expect.stringMatching(/^邮件/)
  });
  expect(mail.text).toHaveLength(32000);
  expect(mail).not.toHaveProperty('html');
  expect(imap.fetchOne).toHaveBeenCalledWith(
    ref.uid,
    expect.objectContaining({
      source: { start: 0, maxLength: 2 * 1024 * 1024 + 1 }
    }),
    { uid: true }
  );
});

it('builds a reply with a verified parent and appends exactly one server-side draft', async () => {
  imap.fetchOne.mockResolvedValue({
    uid: ref.uid,
    envelope: { messageId: '<parent@example.org>' }
  });
  imap.append.mockResolvedValue({ uid: 23, uidValidity: 80n });
  await expect(run({ ...draft, replyTo: ref })).resolves.toMatchObject({
    saved: true,
    sent: false,
    uid: 23,
    uidValidity: '80'
  });
  expect(mark).toHaveBeenCalledBefore(imap.append);
  expect(imap.append).toHaveBeenCalledExactlyOnceWith('草稿箱', expect.any(Buffer), ['\\Draft']);
  const parsed = await simpleParser(imap.append.mock.calls[0]![1]);
  expect(parsed).toMatchObject({ subject: draft.subject, inReplyTo: '<parent@example.org>' });
  expect(parsed.text?.trim()).toEqual(draft.text);
});

it('refuses an inferred shared folder and does not read INBOX to compose a new draft', async () => {
  imap.list.mockResolvedValueOnce([
    {
      listed: true,
      path: 'Shared/Drafts',
      parentPath: 'Shared',
      flags: new Set(),
      specialUse: '\\Drafts',
      specialUseSource: 'name'
    }
  ]);
  await expect(run(draft)).rejects.toMatchObject({ code: 'mail_drafts_missing' });
  expect(imap.mailboxOpen).not.toHaveBeenCalled();
  expect(imap.append).not.toHaveBeenCalled();
});

it('honors revocation before APPEND and never retries an unconfirmed write', async () => {
  const revocation = new AbortController();
  imap.list.mockImplementationOnce(async () => {
    revocation.abort();
    return [{ listed: true, path: 'Drafts', flags: new Set(['\\Drafts']) }];
  });
  await expect(run(draft, revocation.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(mark).not.toHaveBeenCalled();
  expect(imap.append).not.toHaveBeenCalled();
  imap.append.mockRejectedValueOnce(new Error(login.password));
  await expect(run(draft)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(imap.append).toHaveBeenCalledTimes(1);
  expect(imap.close).toHaveBeenCalledTimes(2);
});
