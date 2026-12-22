import { expect, it, vi } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { createFeishuMcpConnector } from '../provider/mcp.js';
import { catalogByName } from '../provider/catalog.js';
import { attachmentLimit } from '../provider/attachment-mcp.js';

const connector = createFeishuMcpConnector();
const bytes = new Uint8Array([0, 255, 121, 2, 0]);
const blob = { name: '资料.bin', mediaType: 'application/octet-stream', content: bytes };
const headers = {
  'content-disposition': "attachment; filename*=UTF-8''%E8%B5%84%E6%96%99.bin",
  'content-type': 'application/octet-stream'
};
const upload = 'drive.files.upload_attachment';
const download = 'drive.files.download_attachment';
const mail = 'mail.attachments.download';
const move = 'drive.files.move';
const ok = (data: unknown) => Response.json({ code: 0, data });
function mock(name: string, api: (req: Request) => Response) {
  const requests: Request[] = [];
  const read = vi.fn(async () => blob);
  const publish = vi.fn(async () => ({ attachmentId: 'saved' }));
  const downloadAttachment = vi.fn(async () => new Response(bytes, { headers }));
  const exec: ConnectorExec = {
    signal: AbortSignal.timeout(10000),
    authority: { runId: 'r', callId: 'c', idempotencyKey: 'key' },
    grant: {
      grantedScopes: catalogByName.get(name)!.scopes[0]!,
      disabledModules: ['mcp-auto'],
      enabledOperations: []
    },
    markEffectStarted() {},
    attachments: { read, publish },
    downloadAttachment,
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
        expect(request.redirect).toBe('manual');
        requests.push(request);
        return api(request);
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    requests,
    read,
    publish,
    downloadAttachment,
    call: (args: unknown, route = 'catalog-write', override: Partial<ConnectorExec> = {}) =>
      connector.invoke(route, { name, arguments: args }, { ...exec, ...override })
  };
}

it('uploads bytes from the Run port only after the matching sensitive grant', async () => {
  const f = mock(upload, () => ok({ file_token: 'remote' }));
  const args = { folderToken: 'folder', attachmentId: 'chosen' };
  await expect(f.call(args)).rejects.toThrow();
  await expect(f.call({ ...args, path: '/etc/private' }, 'catalog-sensitive')).rejects.toThrow();
  await expect(f.call(args, 'catalog-sensitive', { attachments: {} })).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  await expect(f.call(args, 'catalog-sensitive')).resolves.toMatchObject({
    structuredContent: { ...args, fileName: blob.name, size: bytes.length, file_token: 'remote' }
  });
  expect(f.read).toHaveBeenCalledWith('chosen');
  expect(f.requests).toHaveLength(1);
  const form = await f.requests[0]!.formData();
  expect(form.get('parent_node')).toBe('folder');
  expect(form.get('file_name')).toBe(blob.name);
  expect(new Uint8Array(await (form.get('file') as Blob).arrayBuffer())).toEqual(bytes);
});
it('publishes only complete binary downloads and reports the attachment without bytes', async () => {
  const f = mock(download, () => new Response(bytes, { headers }));
  const output = (await f.call({ fileToken: 'remote' })) as { structuredContent: unknown };
  expect(output.structuredContent).toEqual({
    attachmentId: 'saved',
    fileToken: 'remote',
    fileName: blob.name,
    size: bytes.length,
    mediaType: blob.mediaType,
    digest: expect.stringMatching(/^sha256:[\da-f]{64}$/)
  });
  expect(f.publish).toHaveBeenCalledWith({ ...blob, content: Buffer.from(bytes) });
  for (const response of [
    new Response(bytes, { headers: { ...headers, 'content-length': '123' } }),
    new Response(bytes, { headers: { ...headers, 'content-length': String(attachmentLimit + 1) } }),
    new Response(bytes, {
      headers: { ...headers, 'content-disposition': 'attachment; filename="../unsafe.txt"' }
    }),
    ok({ code: 123 }),
    new Response(bytes, { headers, status: 206 })
  ]) {
    const invalid = mock(download, () => response);
    await expect(invalid.call({ fileToken: 'remote' })).rejects.toThrow();
    expect(invalid.publish).not.toHaveBeenCalled();
  }
});

const signed = 'https://sample.feishu.cn/mail/attachment/example?signature=secret';
const mailArgs = { messageId: 'message1', attachmentId: 'file1' };
function mailFixture(url: string, matchedId = 'file1') {
  return mock(mail, (request) =>
    request.url.includes('/attachments/download_url')
      ? ok({ download_urls: [{ attachment_id: matchedId, download_url: url }] })
      : ok({
          message: {
            message_id: 'message1',
            attachments: [
              { id: 'file1', filename: blob.name, attachment_type: 1, is_inline: false }
            ]
          }
        })
  );
}
it('pins mail attachment IDs to the named personal message and keeps signed addresses out of results', async () => {
  const f = mailFixture(signed);
  const output = await f.call(mailArgs);
  expect(f.requests.map((req) => req.url)).toEqual([
    'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me/messages/message1?format=plain_text_full',
    'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me/messages/message1/attachments/download_url?attachment_ids=file1'
  ]);
  expect(f.downloadAttachment).toHaveBeenCalledWith(signed);
  expect(f.publish).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(output)).not.toMatch(/feishu\.cn|signature|secret/);
  for (const invalid of [
    mailFixture('https://fake.invalid/mail/attachment/f'),
    mailFixture('https://example.feishu.cn/api/other'),
    mailFixture(signed, 'different')
  ]) {
    await expect(invalid.call(mailArgs)).rejects.toThrow();
    expect(invalid.downloadAttachment).not.toHaveBeenCalled();
    expect(invalid.publish).not.toHaveBeenCalled();
  }
  const redirect = mailFixture(signed);
  redirect.downloadAttachment.mockResolvedValueOnce(Response.redirect('https://foreign.invalid/'));
  await expect(redirect.call(mailArgs)).rejects.toThrow();
  expect(redirect.publish).not.toHaveBeenCalled();
});

const selection = {
  fileToken: 'thing',
  fileType: 'file',
  sourceFolderToken: 'source',
  targetFolderToken: 'target'
};
function moveFixture(type: string, owner = 'ou_me', parent = 'source', status = 'process') {
  return mock(move, (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/user_info')) return ok({ open_id: 'ou_me' });
    if (url.pathname.endsWith('/metas/batch_query'))
      return ok({
        metas: [
          { doc_token: 'thing', doc_type: type, owner_id: 'ou_me' },
          { doc_token: 'source', doc_type: 'folder', owner_id: 'ou_me' },
          { doc_token: 'target', doc_type: 'folder', owner_id: owner }
        ]
      });
    if (url.pathname.endsWith('/files'))
      return ok({ files: [{ token: 'thing', type, parent_token: parent }], has_more: false });
    if (url.pathname.endsWith('/thing/move'))
      return ok(type === 'folder' ? { task_id: 'task1' } : {});
    if (url.pathname.endsWith('/task_check')) return ok({ status });
    throw Error('unexpected');
  });
}
it('checks both folders, the file and actual source before moving exactly once', async () => {
  const f = moveFixture('file');
  await expect(f.call(selection)).rejects.toThrow();
  await expect(
    f.call(selection, 'catalog-sensitive', {
      grant: { grantedScopes: ['space:document:move'], enabledOperations: [], disabledModules: [] }
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  for (const invalid of [
    moveFixture('file', 'ou_other'),
    moveFixture('file', 'ou_me', 'newParent'),
    moveFixture('folder')
  ]) {
    await expect(invalid.call(selection, 'catalog-sensitive')).rejects.toThrow();
    expect(invalid.requests.some((req) => req.url.endsWith('/move'))).toBe(false);
  }
  await expect(f.call(selection, 'catalog-sensitive')).resolves.toMatchObject({
    structuredContent: { ...selection, outcome: 'moved' }
  });
  const moved = f.requests.filter((req) => req.url.endsWith('/move'));
  expect(moved).toHaveLength(1);
  expect(await moved[0]!.json()).toEqual({ type: 'file', folder_token: 'target' });
});
it('queries only the accepted folder task and never reports pending as complete', async () => {
  const f = moveFixture('folder');
  const folder = { ...selection, fileType: 'folder' };
  await expect(f.call({ ...folder, taskId: 'other' }, 'catalog-sensitive')).rejects.toThrow();
  await expect(f.call(folder, 'catalog-sensitive')).resolves.toMatchObject({
    structuredContent: { ...folder, outcome: 'pending', taskId: 'task1' }
  });
  expect(f.requests.at(-1)?.url).toBe(
    'https://open.feishu.cn/open-apis/drive/v1/files/task_check?task_id=task1'
  );
});
