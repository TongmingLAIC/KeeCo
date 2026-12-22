import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { catalogByName } from '../provider/catalog.js';
import { createFeishuMcpConnector } from '../provider/mcp.js';
import { createFeishuBotConnector } from '../provider/bot-attachment.js';

const connector = createFeishuMcpConnector();
const name = 'im.messages.send_media';
const scopes = ['im:message', 'im:message.send_as_user'];
const image = {
  params: { receive_id_type: 'chat_id' },
  data: { receive_id: 'oc_project', image_key: 'img_v3_01a-b' }
};
const file = {
  params: { receive_id_type: 'open_id' },
  data: { receive_id: 'ou_user', file_key: 'file_v2_01a-b' }
};
const sent = { message_id: 'om_out', msg_type: 'image', chat_id: 'oc_project' };

function fixture(
  receipt: unknown = sent,
  key = 'sealed-call',
  uploaded: unknown = { image_key: image.data.image_key }
) {
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: { runId: 'run', callId: 'call', ...(key && { idempotencyKey: key }) },
    grant: { grantedScopes: scopes, enabledOperations: [], disabledModules: ['mcp-auto'] },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        return Response.json({
          code: 0,
          data: request.url.endsWith('/im/v1/images') ? uploaded : receipt
        });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    botExec: {
      ...exec,
      grant: {
        grantedScopes: ['tenant:tenant:readonly', 'im:resource:upload', 'im:message:send_as_bot'],
        enabledOperations: ['send-attachment'],
        disabledModules: []
      }
    },
    requests,
    discover: () => connector.invoke('discover', { name }, exec),
    call: (args: unknown, route = 'catalog-sensitive', grantedScopes = scopes) =>
      connector.invoke(
        route,
        { name, arguments: args },
        {
          ...exec,
          grant: { ...exec.grant!, grantedScopes }
        }
      )
  };
}

it.each([
  [image, 'image', { image_key: image.data.image_key }],
  [file, 'file', { file_key: file.data.file_key }]
] as const)(
  'sends one uploaded resource to its selected recipient %j',
  async (args, type, content) => {
    const receipt = { ...sent, msg_type: type };
    const f = fixture({ ...receipt, body: { content: 'private' } });
    await expect(f.call(args)).resolves.toMatchObject({ structuredContent: receipt });
    expect(f.requests).toHaveLength(1);
    const request = f.requests[0]!;
    expect(request.url).toBe(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=' +
        args.params.receive_id_type
    );
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('manual');
    expect(request.headers.has('authorization')).toBe(false);
    expect(await request.json()).toEqual({
      receive_id: args.data.receive_id,
      msg_type: type,
      content: JSON.stringify(content),
      uuid: expect.stringMatching(/^[\da-f-]{36}$/)
    });
  }
);

it('requires the sensitive user route, both scopes and a sealed call identifier', async () => {
  const f = fixture();
  expect(catalogByName.get(name)).toMatchObject({
    risk: 'high-risk-write',
    scopes: [scopes],
    remote: false
  });
  await expect(f.discover()).resolves.toMatchObject({ risk: 'high-risk-write' });
  await expect(f.call(image, 'catalog-write')).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  for (const scope of scopes) {
    await expect(f.call(image, 'catalog-sensitive', [scope])).rejects.toMatchObject({
      code: 'feishu_mcp_not_available'
    });
  }
  expect(f.requests).toHaveLength(0);
  const missing = fixture(sent, '');
  await expect(missing.call(image)).rejects.toMatchObject({
    code: 'feishu_write_authority_required'
  });
  expect(missing.requests).toHaveLength(0);
  async function uuid(key: string) {
    const attempt = fixture(sent, key);
    await attempt.call(image);
    return (await attempt.requests[0]!.json()).uuid;
  }
  expect(await uuid('first')).toBe(await uuid('first'));
  expect(await uuid('first')).not.toBe(await uuid('second'));
});

const bot = createFeishuBotConnector();
const photo = {
  name: '发布.png',
  mediaType: 'image/png',
  content: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQImWNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==',
    'base64'
  )
};
const selected = {
  receiveId: image.data.receive_id,
  attachmentId: 'photo-id',
  fileName: photo.name,
  type: 'image'
};
const sendPhoto = (f: ReturnType<typeof fixture>, input: unknown = selected, source = photo) =>
  bot.invoke('send-attachment', input, {
    ...f.botExec,
    attachments: { read: async () => source }
  });

it('FS-O064 sends a selected KeeCo photo to the confirmed group using a message image key', async () => {
  const f = fixture();
  await expect(sendPhoto(f)).resolves.toEqual({
    ...sent,
    attachmentId: selected.attachmentId,
    fileName: photo.name,
    receiveId: selected.receiveId,
    identity: 'app'
  });
  expect(f.requests.map((r) => r.url)).toEqual([
    'https://open.feishu.cn/open-apis/im/v1/images',
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id'
  ]);
  const form = await f.requests[0]!.formData();
  expect(form.get('image_type')).toBe('message');
  const upload = form.get('image') as File;
  expect(upload.name).toBe(photo.name);
  expect(upload.type).toBe(photo.mediaType);
  expect(Buffer.from(await upload.arrayBuffer())).toEqual(photo.content);
  expect(await f.requests[1]!.json()).toEqual({
    receive_id: selected.receiveId,
    msg_type: 'image',
    content: JSON.stringify({ image_key: image.data.image_key }),
    uuid: expect.stringMatching(/^[0-9a-f-]{36}$/)
  });
});

it('refuses ambiguous files, unsupported images or unsealed calls before either bot request', async () => {
  const f = fixture();
  for (const patch of [
    { receiveId: 'oc_group,oc_other' },
    { attachmentId: '/tmp/photo.png' },
    { attachmentId: 'https://example.invalid/photo' },
    { fileName: 'other.png' },
    { image_key: image.data.image_key }
  ])
    await expect(sendPhoto(f, { ...selected, ...patch })).rejects.toThrow();
  for (const patch of [
    { mediaType: 'text/html' },
    { content: Buffer.alloc(0) },
    { content: Buffer.alloc(10 * 1024 * 1024 + 1) }
  ])
    await expect(sendPhoto(f, selected, { ...photo, ...patch })).rejects.toThrow();
  await expect(bot.invoke('send-attachment', selected, f.botExec)).rejects.toMatchObject({
    code: 'feishu_attachment_unavailable'
  });
  expect(f.requests).toHaveLength(0);
  const missing = fixture(sent, '');
  await expect(sendPhoto(missing)).rejects.toMatchObject({
    code: 'feishu_write_authority_required'
  });
  expect(missing.requests).toHaveLength(0);
});

it('does not send with a Drive token or claim delivery for another group or message type', async () => {
  const drive = fixture(sent, 'sealed-call', { file_token: 'file_v2_drive' });
  await expect(sendPhoto(drive)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(drive.requests).toHaveLength(1);
  for (const receipt of [{ ...sent, chat_id: 'oc_other' }, { ...sent, msg_type: 'file' }, {}]) {
    const f = fixture(receipt);
    await expect(sendPhoto(f)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
    expect(f.requests).toHaveLength(2);
  }
});

it('blocks raw content, paths, links, ambiguous keys and recipient mismatches before dispatch', async () => {
  const f = fixture();
  for (const patch of [
    { receive_id: 'ou_other' },
    { receive_id: 'oc_project,oc_other' },
    { image_key: 'https://untrusted.invalid/example' },
    { image_key: 'img_../example' },
    { image_key: 'img_%2Fexample' },
    { image_key: 'file_v2_other' },
    { image_key: '' },
    { file_key: 'file_v2_other' },
    { content: '{"text":"hello"}' },
    { msg_type: 'interactive' },
    { uuid: 'caller-supplied' }
  ])
    await expect(f.call({ ...image, data: { ...image.data, ...patch } })).rejects.toThrow();
  for (const file_key of [
    '/tmp/document',
    'file_C:\\private',
    'file_https://untrusted.invalid',
    'img_x'
  ])
    await expect(f.call({ ...file, data: { ...file.data, file_key } })).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});

it.each([{}, { ...sent, chat_id: 'oc_elsewhere' }, { ...sent, msg_type: 'text' }])(
  'does not retry or claim delivery for an invalid receipt %j',
  async (receipt) => {
    const f = fixture(receipt);
    await expect(f.call(image)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
    expect(f.requests).toHaveLength(1);
  }
);
