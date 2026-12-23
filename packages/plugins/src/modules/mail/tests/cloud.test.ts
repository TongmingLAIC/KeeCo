import { expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import type { ConnectorExec } from '@keeco/connections';
import { invokeCloud } from '../cloud.js';

const email = 'user@example.org';
const draft = { email, to: ['recipient@example.org'], subject: 'Re: 询价', text: '请提供报价。' };
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const graph = 'https://graph.microsoft.com/v1.0/me';
const inbox = graph + '/mailFolders/inbox/messages';
const gref = { mailbox: email + ' (Gmail)', messageId: 'abc' };
const mref = { mailbox: email + ' (Microsoft)', messageId: 'XYZ=' };
const googleMessage = {
  id: gref.messageId,
  threadId: 'thread123',
  labelIds: ['INBOX', 'UNREAD'],
  payload: {
    headers: [
      { name: 'Subject', value: '询价' },
      { name: 'Message-ID', value: '<mail@example.org>' },
      { name: 'From', value: 'Alice <alice@example.org>' }
    ]
  }
};

function execute(provider: 'google-mail' | 'microsoft-mail', ...responses: unknown[]) {
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: { runId: 'run', callId: 'call' },
    grant: { grantedScopes: [], disabledModules: [], enabledOperations: [] },
    markEffectStarted: vi.fn(),
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.url === gmail + '/profile') return Response.json({ emailAddress: email });
        if (request.url === graph + '?$select=id,mail,userPrincipalName')
          return Response.json({ id: 'owner', mail: email });
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next instanceof Response ? next : Response.json(next);
      },
      { boundOrigins: [] }
    )
  };
  return {
    requests,
    exec,
    run: (op: string, data: unknown) => invokeCloud(provider, op, data, exec)
  };
}

it('lists Gmail metadata only, reads text and attachment details, and rejects mail outside INBOX', async () => {
  const html = Buffer.from('<p>你好</p>');
  const { run, requests } = execute(
    'google-mail',
    { messages: [{ id: 'abc' }], nextPageToken: 'cursor' },
    googleMessage,
    {
      ...googleMessage,
      payload: {
        ...googleMessage.payload,
        parts: [
          { mimeType: 'text/html', body: { data: html.toString('base64url'), size: html.length } },
          {
            mimeType: 'application/pdf',
            filename: '附件.pdf',
            body: { attachmentId: 'file', size: 110 }
          }
        ]
      }
    },
    { ...googleMessage, labelIds: ['SENT'] }
  );
  await expect(
    run('list-inbox', { unreadOnly: true, limit: 5, pageToken: 'token' })
  ).resolves.toMatchObject({
    mailbox: gref.mailbox,
    items: [{ messageId: 'abc', unread: true, subject: '询价', from: ['alice@example.org'] }],
    nextPageToken: 'cursor'
  });
  const query = new URL(requests[1]!.url).searchParams;
  expect(query.getAll('labelIds')).toEqual(['INBOX', 'UNREAD']);
  expect(query.get('pageToken')).toBe('token');
  expect(new URL(requests[2]!.url).searchParams.get('format')).toBe('metadata');
  await expect(run('read-message', gref)).resolves.toMatchObject({
    text: expect.stringContaining('你好'),
    attachments: [{ name: '附件.pdf', size: 110 }]
  });
  await expect(run('read-message', gref)).rejects.toMatchObject({ code: 'mail_message_missing' });
  expect(requests.every((r) => r.method === 'GET')).toBe(true);
});

it('persists a Gmail reply on the verified thread, including its MIME references', async () => {
  const { requests, run } = execute('google-mail', googleMessage, { id: 'draft-id' });
  await expect(run('create-draft', { ...draft, replyTo: gref })).resolves.toMatchObject({
    saved: true,
    sent: false,
    draftId: 'draft-id'
  });
  expect(requests.at(-1)).toMatchObject({ url: gmail + '/drafts', method: 'POST' });
  const { message } = await requests.at(-1)!.json();
  expect(message.threadId).toBe('thread123');
  const parsed = await simpleParser(Buffer.from(message.raw, 'base64url'));
  expect(parsed.inReplyTo).toBe('<mail@example.org>');
  expect(parsed.text?.trim()).toBe(draft.text);
});

it('pages only within the Graph inbox and reads text without modifying the message', async () => {
  const summary = { id: mref.messageId, subject: '主题', isRead: false };
  const { requests, run } = execute(
    'microsoft-mail',
    { value: [summary], '@odata.nextLink': inbox + '?$skip=31' },
    { value: [] },
    { ...summary, body: { contentType: 'text', content: 'hello' } },
    { value: [], '@odata.nextLink': 'https://example.org/messages?$skip=2' }
  );
  const page = await run('list-inbox', { unreadOnly: true });
  expect(page).toMatchObject({
    mailbox: mref.mailbox,
    items: [{ messageId: 'XYZ=', unread: true }]
  });
  const pageToken = 'nextPageToken' in page ? page.nextPageToken : null;
  await run('list-inbox', { unreadOnly: true, pageToken });
  const query = new URL(requests[3]!.url).searchParams;
  expect(query.get('$skip')).toBe('31');
  expect(query.get('$filter')).toContain('isRead eq false');
  await expect(run('read-message', mref)).resolves.toMatchObject({
    text: expect.stringContaining('hello')
  });
  expect(requests[5]!.headers.get('Prefer')).toContain('outlook.body-content-type="text"');
  await expect(run('list-inbox', {})).rejects.toMatchObject({ code: 'mail_page_invalid' });
  expect(requests.every((r) => r.method === 'GET' && r.url.startsWith(graph))).toBe(true);
});

it('uses only Graph draft endpoints for new messages and replies', async () => {
  const { requests, run } = execute('microsoft-mail', { id: 'new' }, { id: 'reply' });
  await run('create-draft', draft);
  await run('create-draft', { ...draft, replyTo: mref });
  expect(requests.filter((r) => r.method === 'POST').map((r) => r.url)).toEqual([
    graph + '/messages',
    inbox + '/XYZ%3D/createReply'
  ]);
  const message = await requests[1]!.json();
  expect(message.body).toEqual({ contentType: 'Text', content: draft.text });
  expect(await requests[3]!.json()).toEqual({ message });
});

it('blocks cross-account drafts, unapproved replies and routes injected through message IDs or pagination', async () => {
  const { exec, requests, run } = execute('microsoft-mail');
  await expect(run('create-draft', { ...draft, replyTo: gref })).rejects.toMatchObject({
    code: 'mail_account_mismatch'
  });
  await expect(
    invokeCloud(
      'microsoft-mail',
      'create-draft',
      { ...draft, replyTo: mref },
      {
        ...exec,
        grant: { grantedScopes: [], disabledModules: [], enabledOperations: ['create-draft'] }
      }
    )
  ).rejects.toMatchObject({ code: 'mail_reply_scope' });
  await expect(run('read-message', { ...mref, messageId: '../sendMail' })).rejects.toThrow();
  await expect(
    run('list-inbox', {
      pageToken: Buffer.from('?$skip=10&$expand=attachments').toString('base64url')
    })
  ).rejects.toMatchObject({ code: 'mail_page_invalid' });
  expect(requests.every((r) => r.url.startsWith(graph + '?'))).toBe(true);
  expect(exec.markEffectStarted).not.toHaveBeenCalled();
});

it.each([new Error('private'), new Response(null, { status: 204 })])(
  'never retries an unconfirmed write',
  async (failure) => {
    const { run, requests } = execute('google-mail', failure);
    await expect(run('create-draft', draft)).rejects.toMatchObject({
      code: 'connector_effect_unknown'
    });
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  }
);
