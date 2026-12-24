import { expect, it, vi } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { createFeishuMcpConnector } from '../provider/mcp.js';
import { transferFile, transferLimit } from '../provider/drive-mcp.js';

const mcp = createFeishuMcpConnector();
function transfer(response: Response, scopes: string[]) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe('manual');
    expect(new URL(String(input)).origin).toBe('https://open.feishu.cn');
    return response;
  });
  const exec: ConnectorExec = {
    signal: AbortSignal.timeout(10000),
    authority: { runId: 'run', callId: 'call', idempotencyKey: 'transfer' },
    grant: { disabledModules: ['mcp-auto'], enabledOperations: [], grantedScopes: scopes },
    fetch: Object.assign(fetch, { boundOrigins: ['https://open.feishu.cn'] }),
    markEffectStarted() {}
  };
  return {
    fetch,
    subscription: (name: string, args: unknown) =>
      mcp.invoke('catalog-read', { name, arguments: args }, exec),
    upload: (args: unknown, route = 'catalog-sensitive') =>
      mcp.invoke(route, { name: 'drive.files.upload_text', arguments: args }, exec),
    download: (fileToken: string) =>
      mcp.invoke(
        'catalog-read',
        { name: 'drive.files.download_text', arguments: { fileToken } },
        exec
      )
  };
}

const fileStatus = 'drive.files.get_subscribe';
const userStatus = 'drive.user.subscription_status';
const path = { file_token: 'docxFile1' };
const params = { file_type: 'docx' };
const comment = { event_type: 'drive.notice.comment_add_v1' };
it.each([true, false])(
  'FS-T087 reports only the current user’s document event subscription (%s)',
  async (is_subscribe) => {
    const f = transfer(Response.json({ code: 0, data: { is_subscribe } }), [
      'docs:event:subscribe'
    ]);
    for (const args of [
      { params },
      { path: { file_token: '../other' }, params },
      { path, params: comment },
      { path, params: { file_type: 'folder' } }
    ])
      await expect(f.subscription(fileStatus, args)).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
    await expect(f.subscription(fileStatus, { path, params })).resolves.toMatchObject({
      structuredContent: { scope: 'file_event', ...path, ...params, is_subscribe }
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.fetch.mock.calls[0]).toMatchObject([
      'https://open.feishu.cn/open-apis/drive/v1/files/docxFile1/get_subscribe?file_type=docx',
      { method: 'GET' }
    ]);
  }
);

it('FS-T087 never interprets a denied or missing result as an unsubscribed document', async () => {
  for (const response of [
    { code: 1069603 },
    { code: 0, data: {} },
    { code: 0, data: { is_subscribe: 'false' } }
  ]) {
    const f = transfer(Response.json(response), ['drive:drive']);
    await expect(f.subscription(fileStatus, { path, params })).rejects.toThrow();
    expect(f.fetch).toHaveBeenCalledTimes(1);
  }
});

it('FS-T287 refuses to substitute an account comment event for a document subscription', async () => {
  const f = transfer(Response.json({ code: 0, data: { data: { is_subscribe: true } } }), [
    'docs:document.comment:read'
  ]);
  await expect(f.subscription(fileStatus, { path, params })).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  await expect(f.subscription(userStatus, { path, params: comment })).rejects.toThrow();
  expect(f.fetch).not.toHaveBeenCalled();
  await expect(f.subscription(userStatus, { params: comment })).resolves.toMatchObject({
    structuredContent: { scope: 'user_event', ...comment, is_subscribe: true }
  });
  expect(f.fetch.mock.calls[0]).toMatchObject([
    'https://open.feishu.cn/open-apis/drive/v1/user/subscription_status?event_type=drive.notice.comment_add_v1',
    { method: 'GET' }
  ]);
});

const data = { fileName: '会议纪要.md', folderToken: 'folder1', text: '# 发布\n核对时间 📅' };
const receipt = () => Response.json({ code: 0, data: { file_token: 'file1' } });
it('sends the exact UTF-8 file and destination, not a host path', async () => {
  const f = transfer(receipt(), ['drive:file:upload']);
  await expect(f.upload(data)).resolves.toMatchObject({
    structuredContent: {
      file_token: 'file1',
      folderToken: 'folder1',
      size: Buffer.byteLength(data.text)
    }
  });
  const [url, init] = f.fetch.mock.calls[0]!;
  expect(url).toBe('https://open.feishu.cn/open-apis/drive/v1/files/upload_all');
  const request = new Request(url, init);
  expect(request.method).toBe('POST');
  const form = await request.formData();
  expect(form.get('size')).toBe(String(Buffer.byteLength(data.text)));
  expect(form.get('parent_node')).toBe('folder1');
  expect(form.get('parent_type')).toBe('explorer');
  expect(form.get('file_name')).toBe(data.fileName);
  expect(await (form.get('file') as File).text()).toBe(data.text);
});

it('refuses invalid paths, control bytes, excessive sizes, extra parameters and the wrong grant before sending', async () => {
  const f = transfer(receipt(), ['drive:file:upload']);
  for (const change of [
    { fileName: '../file.txt' },
    { fileName: 'a.exe' },
    { fileName: 'C:notes.txt' },
    { text: 'a\0b' },
    { text: '字'.repeat(transferLimit / 2) },
    { folderToken: 'a/b' },
    { path: 'file.txt' }
  ])
    await expect(f.upload({ ...data, ...change })).rejects.toThrow();
  await expect(f.upload(data, 'catalog-write')).rejects.toThrow();
  await expect(f.download('file1')).rejects.toThrow();
  expect(f.fetch).not.toHaveBeenCalled();
  const read = transfer(receipt(), ['drive:file:download']);
  await expect(read.download('../..')).rejects.toThrow();
  await expect(read.upload(data)).rejects.toThrow();
  expect(read.fetch).not.toHaveBeenCalled();
});
const headers = {
  'content-type': 'application/octet-stream',
  'content-disposition': 'attachment; filename=notes.txt'
};
it('reads complete UTF-8 only and never treats an API envelope as a file', async () => {
  const f = transfer(new Response(data.text, { headers }), ['drive:file:download']);
  await expect(f.download('file1')).resolves.toMatchObject({
    structuredContent: { fileToken: 'file1', text: data.text }
  });
  expect(f.fetch.mock.calls[0]![0]).toBe(
    'https://open.feishu.cn/open-apis/drive/v1/files/file1/download'
  );
  for (const response of [
    Response.json({ code: 99991672 }),
    new Response('part', { headers: { ...headers, 'content-length': '30' } }),
    new Response('part', { headers: { ...headers, 'content-range': 'bytes 0-3/8' } }),
    new Response(new Uint8Array([0xc3, 0x28]), { headers }),
    new Response('a\0b', { headers }),
    new Response('字'.repeat(transferLimit / 2), { headers }),
    new Response('restricted', { status: 403 })
  ])
    await expect(transfer(response, ['drive:drive:readonly']).download('file1')).rejects.toThrow();
});

it('recognizes a definite refusal and leaves an ambiguous upload unconfirmed', async () => {
  const refused = transfer(Response.json({ code: 1061043 }, { status: 400 }), [
    'drive:file:upload'
  ]);
  await expect(refused.upload({ ...data, fileName: 'a.MD' })).rejects.toMatchObject({
    code: 'feishu_upload_rejected',
    executionNotStarted: true
  });
  const uncertain = transfer(new Response(null, { status: 502 }), ['drive:file:upload']);
  await expect(uncertain.upload({ ...data, fileName: 'b.TXT' })).rejects.toMatchObject({
    code: 'connector_effect_unknown'
  });
});
it('cancels a queued upload without waiting for or interrupting the first request', async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const first = transferFile('upload', AbortSignal.timeout(3000), () => gate);
  const abort = new AbortController();
  const send = vi.fn(async () => {});
  const second = transferFile('upload', abort.signal, send);
  abort.abort();
  try {
    await expect(second).rejects.toBe(abort.signal.reason);
  } finally {
    release();
    await first;
  }
  expect(send).not.toHaveBeenCalled();
});
