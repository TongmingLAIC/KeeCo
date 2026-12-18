import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';

const connector = createFeishuMcpConnector();
const search = 'search-v2-message-create';
const get = 'im-v1-message-get';
const history = 'im-v1-message-list';
const send = 'im-v1-message-create';
const folders = 'mail-v1-user-mailbox-folder-list';
const listMail = 'mail-v1-user-mailbox-message-list';
const getMail = 'mail-v1-user-mailbox-message-get';
const message = {
  message_id: 'om_test',
  msg_type: 'text',
  chat_id: 'oc_chat',
  body: { content: '{"text":"测试"}' }
};
const text = {
  params: { receive_id_type: 'chat_id' },
  data: { receive_id: 'oc_chat', text: '时间调整为 10:00\n请查收' }
};

function fixture(data: unknown, key?: string) {
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: {
      runId: 'run',
      callId: 'call',
      operationVersion: '1.0.0',
      ...(key ? { idempotencyKey: key } : {})
    },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
        expect(request.redirect).toBe('manual');
        expect(request.headers.has('authorization')).toBe(false);
        return Response.json({ code: 0, data });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    requests,
    call: (id: string, args: unknown) => connector.invoke(id, { arguments: args }, exec)
  };
}

it('searches by keyword and opens the selected message without exposing unrelated response data', async () => {
  const result = { items: ['om_test'], has_more: true, page_token: 'next' };
  const query = { query: '周会', chat_ids: ['oc_chat'] };
  const f = fixture({ ...result, extra: 'sensitive' });
  await expect(f.call(search, { data: query, params: { page_size: 3 } })).resolves.toEqual(
    expect.objectContaining({ structuredContent: result })
  );
  const request = f.requests[0]!;
  expect(request.method).toBe('POST');
  expect(new URL(request.url).pathname).toBe('/open-apis/search/v2/message');
  expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual({
    page_size: '3',
    user_id_type: 'open_id'
  });
  expect(await request.json()).toEqual(query);
  const detail = fixture({ items: [{ ...message, private: 'sensitive' }] });
  await expect(detail.call(get, { path: { message_id: 'om_test' } })).resolves.toEqual(
    expect.objectContaining({ structuredContent: { items: [message] } })
  );
  expect(detail.requests[0]?.url).toBe(
    'https://open.feishu.cn/open-apis/im/v1/messages/om_test?user_id_type=open_id'
  );
});

it('paginates visible history and omits the body for withdrawn messages', async () => {
  const f = fixture({ items: [{ ...message, deleted: true }], has_more: false });
  const params = { container_id_type: 'thread', container_id: 'omt_1', page_token: 'x&y' };
  const result = await f.call(history, { params });
  expect(JSON.stringify(result)).not.toContain('测试');
  expect(Object.fromEntries(new URL(f.requests[0]!.url).searchParams)).toEqual(params);
  await expect(
    f.call(history, { params: { ...params, start_time: '1720114101' } })
  ).rejects.toMatchObject({ code: 'feishu_invalid_input' });
  expect(f.requests).toHaveLength(1);
});

it('reads only the connected mailbox and decodes the plain text body', async () => {
  const folder = { id: 'INBOX', name: '收件箱', unread_message_count: 1 };
  const f = fixture({ items: [folder] });
  await expect(f.call(folders, {})).resolves.toMatchObject({
    structuredContent: { items: [folder] }
  });
  const mailbox = 'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me';
  expect(f.requests[0]?.url).toBe(mailbox + '/folders');
  const id = 'TUlHc1NoWFhJMXgyUi9VZTNVL3h6UnlkRUdzPQ==';
  const list = fixture({ items: [id], has_more: false });
  await expect(list.call(listMail, { params: { only_unread: true } })).resolves.toMatchObject({
    structuredContent: { items: [id] }
  });
  expect(list.requests[0]?.url).toBe(
    mailbox + '/messages?page_size=20&folder_id=INBOX&only_unread=true'
  );
  const mail = {
    message_id: id,
    subject: '进度',
    security_level: { is_risk: true, risk_banner_reason: 'PHISHING' }
  };
  const detail = fixture({
    message: {
      ...mail,
      body_plain_text: Buffer.from('中文正文').toString('base64url'),
      body_html: 'unsafe',
      bcc: [],
      private: 'sensitive'
    }
  });
  await expect(detail.call(getMail, { path: { message_id: id } })).resolves.toEqual(
    expect.objectContaining({
      structuredContent: { message: { ...mail, body_plain_text: '中文正文' } }
    })
  );
  expect(detail.requests[0]?.url).toBe(
    mailbox + '/messages/' + encodeURIComponent(id) + '?format=plain_text_full'
  );
});

it('sends one text message under user authority with a stable host-derived duplicate guard', async () => {
  expect(connector.operations.find((op) => op.id === send)).toMatchObject({
    credentialIdentities: ['user'],
    effect: 'external-unknown',
    requiredScopeAlternatives: [['im:message', 'im:message.send_as_user']]
  });
  const deliver = async (key: string) => {
    const f = fixture(message, key);
    await expect(f.call(send, text)).resolves.toEqual(
      expect.objectContaining({
        structuredContent: { message_id: 'om_test', chat_id: 'oc_chat', msg_type: 'text' }
      })
    );
    expect(f.requests).toHaveLength(1);
    const request = f.requests[0]!;
    expect(request.url).toBe(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id'
    );
    expect(request.method).toBe('POST');
    const body = await request.json();
    expect(body).toEqual({
      receive_id: 'oc_chat',
      msg_type: 'text',
      content: JSON.stringify({ text: text.data.text }),
      uuid: expect.stringMatching(/^[\da-f-]{36}$/)
    });
    return body.uuid;
  };
  const id = await deliver('sealed-key');
  expect(await deliver('sealed-key')).toBe(id);
  expect(await deliver('different-key')).not.toBe(id);
  const f = fixture(message);
  await expect(f.call(send, text)).rejects.toMatchObject({
    code: 'feishu_write_authority_required'
  });
  expect(f.requests).toHaveLength(0);
});

it('leaves missing or mismatched write receipts unconfirmed without retrying', async () => {
  const direct = fixture({}, 'direct');
  await expect(
    direct.call(send, {
      params: { receive_id_type: 'open_id' },
      data: { receive_id: 'ou_person', text: '周会' }
    })
  ).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(direct.requests).toHaveLength(1);
  expect(direct.requests[0]?.url).toContain('?receive_id_type=open_id');
  const chat = fixture({ ...message, chat_id: 'oc_other' }, 'chat');
  await expect(chat.call(send, text)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(chat.requests).toHaveLength(1);
});

it('rejects mailbox overrides, path changes, malformed queries and custom message payloads before egress', async () => {
  const f = fixture({}, 'authority');
  for (const [id, args] of [
    [folders, { path: { user_mailbox_id: 'other@example.com' } }],
    [listMail, { params: { user_mailbox_id: 'other@example.com' } }],
    [listMail, { params: { page_size: 21 } }],
    [getMail, { path: { user_mailbox_id: 'other@example.com', message_id: 'abc' } }],
    [getMail, { path: { message_id: 'get_by_card' } }],
    [getMail, { path: { message_id: '../other' } }],
    [get, { path: { message_id: 'om_test?user_id_type=user_id' } }],
    [search, { data: { query: '  ' } }],
    [
      history,
      {
        params: {
          container_id_type: 'chat',
          container_id: 'oc_test',
          start_time: '1700000000',
          end_time: '1600000000'
        }
      }
    ],
    [send, { ...text, useUAT: false }],
    [send, { ...text, data: { ...text.data, uuid: 'chosen' } }],
    [send, { ...text, data: { ...text.data, msg_type: 'interactive', content: '{}' } }],
    [send, { ...text, data: { ...text.data, receive_id: 'ou_person' } }],
    [send, { ...text, data: { ...text.data, receive_id: 'oc_chat,oc_second' } }],
    [send, { ...text, data: { ...text.data, text: '<at user_id="all">所有人</at>' } }]
  ] as const)
    await expect(f.call(id, args)).rejects.toMatchObject({ code: 'feishu_invalid_input' });
  expect(f.requests).toHaveLength(0);
});
