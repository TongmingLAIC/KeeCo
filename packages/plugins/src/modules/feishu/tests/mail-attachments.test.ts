import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { createFeishuMcpConnector } from '../provider/mcp.js';

const letter = { to: ['user@example.com'], subject: '附件', text: '请查收。' };
const markdown = { fileName: '工作计划'.repeat(8) + '.md', text: '# 日程\n--=_KeeCo_text_parts' };
const plain = { fileName: 'notes.txt', text: 'hello\r\nworld' };
const messageId = 'Message1==';
const mailbox = 'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me';

function fixture(message?: unknown) {
  const requests: Request[] = [];
  const connector = createFeishuMcpConnector();
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: { runId: 'run', callId: 'draft', idempotencyKey: 'test' },
    grant: {
      grantedScopes: ['mail:user_mailbox.message:modify', 'mail:user_mailbox:readonly'],
      enabledOperations: [],
      disabledModules: ['mcp-auto']
    },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        const data = message
          ? { message }
          : request.method === 'GET'
            ? { primary_email_address: 'me@example.com' }
            : { draft: { id: 'draft1' } };
        return Response.json({ code: 0, data });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    requests,
    save: (attachments: unknown[]) =>
      connector.invoke(
        'catalog-write',
        {
          name: 'mail.user_mailbox.draft.create',
          arguments: { data: { ...letter, attachments } }
        },
        exec
      ),
    read: () =>
      connector.invoke(
        'mail-v1-user-mailbox-message-get',
        {
          arguments: { path: { message_id: messageId } }
        },
        {
          ...exec,
          grant: {
            grantedScopes: [
              'mail:user_mailbox.message:readonly',
              'mail:user_mailbox.message.subject:read',
              'mail:user_mailbox.message.body:read',
              'mail:user_mailbox.message.address:read'
            ],
            enabledOperations: [],
            disabledModules: []
          }
        }
      )
  };
}

it('saves separate UTF-8 attachments without sending mail or reading external files', async () => {
  const f = fixture();
  const attachments = [plain, markdown];
  const result = await f.save(attachments);
  expect(result).toMatchObject({
    structuredContent: {
      ...letter,
      draft_id: 'draft1',
      attachments: attachments.map(({ fileName, text }) => ({
        fileName,
        size: Buffer.byteLength(text)
      }))
    }
  });
  expect(JSON.stringify(result)).not.toContain('# 日程');
  expect(f.requests.map((r) => [r.method, r.url])).toEqual([
    ['GET', mailbox + '/profile'],
    ['POST', mailbox + '/drafts']
  ]);
  const { raw } = await f.requests[1]!.json();
  const eml = Buffer.from(raw, 'base64url').toString();
  const boundary = /multipart\/mixed; boundary="([^"]+)"/.exec(eml)![1]!;
  const parts = eml.split('\r\n--' + boundary);
  expect(parts).toHaveLength(5);
  expect(parts.at(-1)).toBe('--\r\n');
  expect(
    parts.slice(1, 4).map((part) => Buffer.from(part.split('\r\n\r\n')[1]!, 'base64').toString())
  ).toEqual([letter.text, plain.text, markdown.text]);
  expect(parts[2]).toContain('filename="notes.txt"');
  expect(parts[3]).toContain('Content-Type: text/markdown; charset=UTF-8');
  const encoded = [...parts[3]!.matchAll(/filename\*\d+\*=([^;\r]+)/g)].map((m) => m[1]).join('');
  expect(decodeURIComponent(encoded)).toBe("UTF-8''" + markdown.fileName);
});

it('rejects source paths, binary data, injection, oversize and duplicate attachments before lookup', async () => {
  const f = fixture();
  for (const attachments of [
    [plain, plain],
    [plain, { ...plain, fileName: 'NOTES.TXT' }],
    [{ ...plain, fileName: '../data.txt' }],
    [{ ...plain, fileName: 'C:\\data.txt' }],
    [{ ...plain, fileName: 'x\r\nBcc: me@example.com.txt' }],
    [{ ...plain, fileName: 'data.bin' }],
    [{ ...plain, text: '\u0000' }],
    [{ ...plain, text: '字'.repeat(22_000) }],
    [{ ...plain, url: 'https://example.com/a.txt' }],
    [{ ...plain, path: '/tmp/read.txt' }],
    [plain, markdown, { ...plain, fileName: '3.txt' }, { ...plain, fileName: '4.txt' }]
  ])
    await expect(f.save(attachments)).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});

it('returns only attachment metadata for the requested message without following signed URLs', async () => {
  const attachment = {
    id: 'att123',
    filename: '会议纪要.docx',
    attachment_type: 1,
    is_inline: false
  };
  const f = fixture({
    message_id: messageId,
    attachments: [
      {
        ...attachment,
        download_url: 'https://untrusted.invalid/secret',
        raw: 'private',
        cid: 'private'
      }
    ]
  });
  const result = await f.read();
  expect(result).toMatchObject({
    structuredContent: { message: { message_id: messageId, attachments: [attachment] } }
  });
  expect(JSON.stringify(result)).not.toMatch(/untrusted|secret|private/);
  expect(f.requests.map((r) => r.url)).toEqual([
    mailbox + '/messages/' + encodeURIComponent(messageId) + '?format=plain_text_full'
  ]);
});
