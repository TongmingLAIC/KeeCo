import { messagingApplicationIds as CHANNEL_PROVIDERS } from '@keeco/plugins/composition/messaging-applications';
import {
  ConfirmedDeliveryRejection,
  InMemoryOutboundStore,
  InboundService,
  OutboundDispatcher,
  OutboundRunCompletion,
  OutboundService,
  SqlOutboundStore,
  channelRegistryPlugin,
  createCredentialBackedChannelPlugin,
  decodeChannelPayload,
  encodeChannelPayload,
  parseChannelInput,
  splitChannelText,
  writeChannelGrant,
  type ChannelContent,
  type OutboundCipher,
  type OutboundEnqueueRequest,
  type StartConversationRequest
} from '@keeco/channels';

it.each(['null', '[]', '{', '{"text":4}'])(
  'rejects a malformed durable channel envelope (%s)',
  (value) => {
    expect(() => decodeChannelPayload(Buffer.from('\0keeco-channel:1\n' + value))).toThrow(
      'payload_unreadable'
    );
  }
);
import { Context } from '@keeco/cordis';
import { InMemoryCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import {
  createDingtalkChannelAdapter,
  decodeDingtalkEvent,
  sendDingtalkMessage
} from '@keeco/plugins/connections/channels/dingtalk';
import {
  createTelegramChannelAdapter,
  decodeTelegramEvent,
  sendTelegramMessage
} from '@keeco/plugins/connections/channels/telegram';
import {
  createWechatChannelAdapter,
  sendWechatMessage
} from '@keeco/plugins/connections/channels/wechat';
import {
  createWecomChannelAdapter,
  sendWecomMessage
} from '@keeco/plugins/connections/channels/wecom';
import {
  validateFeishuCardV2,
  createFeishuChannelAdapter,
  sendFeishuMessage,
  updateFeishuCard
} from '@keeco/plugins/feishu/channels';
import Fastify from 'fastify';
import { createHmac } from 'node:crypto';
import type { StorageEngine } from '@keeco/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerChannelRoutes } from '../apps/api/src/channels.js';

const genui: ChannelContent = {
  type: 'genui',
  sessionId: 'session-1',
  surfaceId: 'surface-1',
  dataRevision: 2,
  title: '任务结果',
  summary: '查看结果并继续操作',
  url: 'https://keeco.example/app/sessions/session-1'
};
const card = {
  schema: '2.0' as const,
  config: { update_multi: true },
  body: {
    elements: [
      { tag: 'markdown', content: '**结果**' },
      { tag: 'table', columns: [], rows: [] }
    ]
  }
};
const delivery = { text: 'hello', providerConversation: 'user:alice' };
const cipher: OutboundCipher = {
  seal: async (bytes) => bytes.toString('base64'),
  open: async (value) => Buffer.from(value, 'base64')
};
const request: OutboundEnqueueRequest = {
  actor: { tenantId: 'tenant', userId: 'owner' },
  collaborationId: 'session',
  runId: 'run',
  provider: 'feishu',
  accountId: 'app',
  providerConversation: 'chat:room',
  kind: 'final_reply',
  text: 'hello'
};
const calls: { url: string; method: string; body: Record<string, unknown>; headers: Headers }[] =
  [];
function upstream(fail?: (url: string, body: Record<string, unknown>) => unknown) {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, method: init?.method ?? 'GET', body, headers: new Headers(init?.headers) });
      let result = fail?.(url, body);
      if (result === undefined) {
        if (url.includes('tenant_access_token'))
          result = { code: 0, tenant_access_token: 'tenant-token' };
        else if (url.includes('accessToken')) result = { accessToken: 'ding-token' };
        else if (url.includes('/gettoken')) result = { errcode: 0, access_token: 'wecom-token' };
        else if (url.includes('/cgi-bin/token')) result = { access_token: 'wechat-token' };
        else if (url.includes('api.telegram.org')) result = { ok: true, result: { message_id: 1 } };
        else if (url.includes('dingtalk.com'))
          result = {
            processQueryKey: 'query-1',
            invalidStaffIdList: [],
            flowControlledStaffIdList: []
          };
        else if (url.includes('feishu.cn')) result = { code: 0, data: { message_id: 'om_1' } };
        else result = { errcode: 0, errmsg: 'ok' };
      }
      return new Response(JSON.stringify(result), { status: 200 });
    })
  );
}
afterEach(() => vi.unstubAllGlobals());

async function installed() {
  const ctx = new Context();
  const store = new InMemoryCredentialStore();
  await ctx.plugin(createCredentialsPlugin(store));
  await ctx.plugin(channelRegistryPlugin);
  const creators = {
    feishu: createFeishuChannelAdapter,
    wecom: createWecomChannelAdapter,
    dingtalk: createDingtalkChannelAdapter,
    wechat: createWechatChannelAdapter,
    telegram: createTelegramChannelAdapter
  };
  for (const provider of CHANNEL_PROVIDERS) {
    await writeChannelGrant(store, 'tenant', provider, {
      appId: provider === 'telegram' ? '12345:isolated-bot-token' : 'app',
      appSecret: 'secret',
      verificationToken: 'verify',
      encryptKey: '',
      botOpenId: 'robot',
      groupMentions: true,
      timestampWindowSec: 300,
      agentId: 7
    });
    await ctx.plugin(
      createCredentialBackedChannelPlugin(provider, (credentials) =>
        creators[provider as keyof typeof creators]({ credentials })
      )
    );
  }
  return { ctx, store };
}

function dingEvent(overrides: Record<string, unknown> = {}) {
  return {
    robotCode: 'robot',
    msgId: 'message-1',
    msgtype: 'text',
    text: { content: '/run inspect' },
    senderStaffId: 'staff-1',
    senderCorpId: 'corp',
    conversationType: '1',
    conversationId: 'conversation',
    ...overrides
  };
}
function dingHeaders(timestamp = String(Date.now())) {
  return {
    timestamp,
    nonce: '',
    signature: createHmac('sha256', 'secret').update(`${timestamp}\nsecret`).digest('base64'),
    query: {}
  };
}

describe('credential-backed channel messaging', () => {
  it('treats malformed HTTP 200 send responses as unknown outcomes instead of retryable rejections', async () => {
    upstream((url) => (url.includes('/custom/send') ? {} : undefined));
    try {
      await sendWechatMessage({ appId: 'app', appSecret: 'secret' }, delivery);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ConfirmedDeliveryRejection);
    }
  });
  it('mounts five bidirectional adapters, preserves capabilities and sends through current grants', async () => {
    upstream();
    const { ctx, store } = await installed();
    try {
      for (const provider of CHANNEL_PROVIDERS) {
        const registry = ctx.channelRegistry.registry;
        expect(registry.decoder(provider)).not.toBeNull();
        expect(registry.capabilities(provider)?.outbound).toContain('genui');
        await registry.sender(provider)!.send({
          tenantId: 'tenant',
          provider,
          accountId: provider === 'telegram' ? 'telegram-bot:12345' : 'app',
          providerConversation:
            provider === 'telegram'
              ? '123'
              : provider === 'dingtalk'
                ? 'staff:alice'
                : 'user:alice',
          text: 'hello'
        });
      }
      expect(calls.some((c) => c.url.includes('/message/send') && c.body['agentid'] === 7)).toBe(
        true
      );
      await store.modifyRecord('tenant', 'feishu/default' as never, (current) => ({
        ...(current as object),
        appSecret: 'rotated'
      }));
      await ctx.channelRegistry.registry
        .sender('feishu')!
        .send({ tenantId: 'tenant', provider: 'feishu', accountId: 'app', ...delivery });
      expect(
        calls.filter((c) => c.url.includes('tenant_access_token')).at(-1)?.body['app_secret']
      ).toBe('rotated');
      expect(ctx.channelRegistry.registry.sender('feishu')?.update).toBeTypeOf('function');
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('sends and updates JSON 2.0 cards, returning provider message IDs', async () => {
    upstream();
    const credentials = { appId: 'app', appSecret: 'secret' };
    expect(await sendFeishuMessage(credentials, { ...delivery, content: genui })).toEqual({
      messageIds: ['om_1']
    });
    const sent = calls.at(-1)!;
    const body = JSON.parse(sent.body['content'] as string);
    expect(sent.url).toContain('receive_id_type=open_id');
    expect(body.schema).toBe('2.0');
    expect(body.elements).toBeUndefined();
    expect(body.body.elements[1].behaviors[0]).toEqual({
      type: 'open_url',
      default_url: genui.url
    });
    const native: ChannelContent = {
      type: 'card',
      format: 'feishu-card-2.0',
      card,
      fallbackText: '结果摘要'
    };
    await sendFeishuMessage(credentials, { ...delivery, content: native });
    expect(JSON.parse(calls.at(-1)!.body['content'] as string)).toEqual(card);
    await updateFeishuCard(credentials, 'om_1', native);
    expect(calls.at(-1)?.method).toBe('PATCH');
    expect(calls.at(-1)?.url.endsWith('/im/v1/messages/om_1')).toBe(true);
  });

  it('renders Markdown as v2 cards and keeps plain messages text', async () => {
    upstream();
    await sendFeishuMessage(
      { appId: 'app', appSecret: 'secret' },
      { ...delivery, content: { type: 'markdown', text: '**hello**' } }
    );
    expect(JSON.parse(calls.at(-1)!.body['content'] as string)).toMatchObject({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '**hello**' }] }
    });
    await sendFeishuMessage({ appId: 'app', appSecret: 'secret' }, delivery);
    expect(calls.at(-1)?.body).toMatchObject({ msg_type: 'text', content: '{"text":"hello"}' });
  });

  it('routes WeCom users and groups to their correct endpoints', async () => {
    upstream();
    const credentials = { appId: 'corp', appSecret: 'secret', agentId: 42 };
    await sendWecomMessage(credentials, delivery);
    expect(calls.at(-1)?.body).toMatchObject({ touser: 'alice', agentid: 42, msgtype: 'text' });
    await sendWecomMessage(credentials, { ...delivery, providerConversation: 'chat:room' });
    expect(calls.at(-1)?.url).toContain('/appchat/send');
    expect(calls.at(-1)?.body).toMatchObject({ chatid: 'room', msgtype: 'text' });
    await sendWecomMessage(credentials, { ...delivery, content: genui });
    expect(calls.at(-1)?.body).toMatchObject({ msgtype: 'textcard', textcard: { url: genui.url } });
  });

  it('checks business errors even when upstream returns HTTP 200', async () => {
    upstream((url) => (url.includes('/custom/send') ? { errcode: 40003 } : undefined));
    await expect(
      sendWechatMessage({ appId: 'app', appSecret: 'secret' }, delivery)
    ).rejects.toBeInstanceOf(ConfirmedDeliveryRejection);
    upstream((url) =>
      url.includes('/message/send') ? { errcode: 0, invaliduser: 'alice' } : undefined
    );
    await expect(
      sendWecomMessage({ appId: 'corp', appSecret: 'secret', agentId: 7 }, delivery)
    ).rejects.toThrow('delivery_failed');
    upstream((url) => (url.includes('sendMessage') ? { ok: false, error_code: 400 } : undefined));
    await expect(sendTelegramMessage('token', delivery)).rejects.toThrow('delivery_failed');
    upstream((url) => (url.includes('/im/v1/messages') ? { code: 230001 } : undefined));
    await expect(
      sendFeishuMessage({ appId: 'app', appSecret: 'secret' }, delivery)
    ).rejects.toThrow('delivery_failed');
  });

  it('accepts DingTalk v1 receipts and distinguishes private/group destinations', async () => {
    upstream();
    const credentials = { appId: 'app', appSecret: 'secret', robotCode: 'robot' };
    await sendDingtalkMessage(credentials, { ...delivery, providerConversation: 'staff:alice' });
    expect(calls.at(-1)?.body['userIds']).toEqual(['alice']);
    await sendDingtalkMessage(credentials, { ...delivery, providerConversation: 'cid:group' });
    expect(calls.at(-1)?.body['openConversationId']).toBe('group');
    upstream((url) =>
      url.includes('batchSend')
        ? { processQueryKey: 'query', invalidStaffIdList: ['alice'] }
        : undefined
    );
    await expect(sendDingtalkMessage(credentials, delivery)).rejects.toThrow('delivery_failed');
  });

  it('degrades native cards to readable text on other providers and GenUI to a Telegram URL button', async () => {
    upstream();
    const content: ChannelContent = {
      type: 'card',
      format: 'feishu-card-2.0',
      card,
      fallbackText: '请打开工作台'
    };
    await sendWechatMessage({ appId: 'app', appSecret: 'secret' }, { ...delivery, content });
    expect(calls.at(-1)?.body['text']).toEqual({ content: '请打开工作台' });
    await sendTelegramMessage('token', { ...delivery, content: genui });
    expect(calls.at(-1)?.body['reply_markup']).toEqual({
      inline_keyboard: [[{ text: '打开交互页面', url: genui.url }]]
    });
  });

  it('splits long UTF-8 messages without loss and never replays partial sends', async () => {
    const text = '中文🙂'.repeat(900);
    upstream();
    await sendWecomMessage(
      { appId: 'corp', appSecret: 'secret', agentId: 7 },
      { ...delivery, text }
    );
    const parts = calls
      .filter((c) => c.url.includes('/message/send'))
      .map((c) => (c.body['text'] as { content: string }).content);
    expect(parts.join('')).toBe(text);
    expect(parts.every((p) => Buffer.byteLength(p) <= 2048)).toBe(true);
    let sent = 0;
    upstream((url) =>
      url.includes('/custom/send') && ++sent === 2 ? { errcode: 45009 } : undefined
    );
    try {
      await sendWechatMessage({ appId: 'app', appSecret: 'secret' }, { ...delivery, text });
      expect.unreachable();
    } catch (error) {
      expect(error).not.toBeInstanceOf(ConfirmedDeliveryRejection);
    }
  });

  it('receives signed DingTalk HTTP messages through the host and passes typed commands after identity resolution', async () => {
    const { ctx } = await installed();
    const app = Fastify();
    const requests: StartConversationRequest[] = [];
    const inbound = new InboundService({
      identities: {
        async resolveActor() {
          return { tenantId: 'tenant', userId: 'owner' };
        }
      },
      conversations: {
        async startConversation(input) {
          requests.push(input);
          return { sessionId: input.sessionId, conversationId: 'input', created: true };
        }
      },
      launcher: null,
      completion: null,
      routes: null,
      outbound: null,
      statusNotice: false,
      admissionLimiter: null
    });
    registerChannelRoutes(app, {
      registry: ctx.channelRegistry.registry,
      inbound,
      botLink: null,
      requireAdmin: async () => false
    });
    try {
      const headers = dingHeaders();
      const reply = await app.inject({
        method: 'POST',
        url: '/integrations/dingtalk/events',
        headers: {
          timestamp: headers.timestamp,
          sign: headers.signature,
          'content-type': 'application/json'
        },
        payload: dingEvent()
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.json().status).toBe('admitted');
      expect(requests[0]?.input).toMatchObject({
        type: 'command',
        name: 'run',
        arguments: 'inspect'
      });
      const bad = await app.inject({
        method: 'POST',
        url: '/integrations/dingtalk/events',
        headers: {
          timestamp: headers.timestamp,
          sign: 'wrong',
          'content-type': 'application/json'
        },
        payload: dingEvent()
      });
      expect(bad.statusCode).toBe(401);
      expect(requests).toHaveLength(1);
    } finally {
      await app.close();
      await ctx.fiber.dispose();
    }
  });

  it('normalizes DingTalk group routing, rejects other robots and stale callbacks', () => {
    const credentials = { appId: 'app', appSecret: 'secret', robotCode: 'robot' };
    const decode = (event: Record<string, unknown>, headers = dingHeaders()) =>
      decodeDingtalkEvent(credentials, headers, Buffer.from(JSON.stringify(event)));
    expect(
      decode(dingEvent({ conversationType: '2', isInAtList: true })).message?.providerConversation
    ).toBe('cid:conversation');
    expect(decode(dingEvent({ conversationType: '2' }))).toEqual({ ignored: 'bot_not_mentioned' });
    expect(() => decode(dingEvent({ robotCode: 'other' }))).toThrow();
    expect(() => decode(dingEvent(), dingHeaders('1'))).toThrow();
    expect(() => decode(dingEvent({ senderStaffId: '' }))).toThrow();
  });

  it('accepts Telegram group commands only when explicitly addressed to this bot', () => {
    const update = (text: string) =>
      Buffer.from(
        JSON.stringify({
          update_id: 1,
          message: { from: { id: 7 }, chat: { id: -1, type: 'supergroup' }, text }
        })
      );
    const options = { groupMentions: true, botUsername: 'keeco_bot' };
    expect(
      decodeTelegramEvent('12345:isolated-bot-token', update('/run@keeco_bot inspect'), options)
        .message?.text
    ).toBe('/run inspect');
    expect(
      decodeTelegramEvent('12345:isolated-bot-token', update('@keeco_bot hello'), options).message
        ?.text
    ).toBe('hello');
    expect(
      decodeTelegramEvent('12345:isolated-bot-token', update('/run@other inspect'), options).message
    ).toBeUndefined();
    expect(
      decodeTelegramEvent('12345:isolated-bot-token', update('hello'), options).message
    ).toBeUndefined();
  });
});

describe('durable structured channel content', () => {
  it('validates JSON 2.0 envelopes and rejects legacy cards, invalid sharing and oversized content', () => {
    expect(validateFeishuCardV2(card)).toEqual(card);
    for (const invalid of [
      { schema: '1.0', elements: [] },
      { ...card, config: { update_multi: false } },
      { ...card, body: { elements: [{ tag: 'action' }] } },
      { ...card, body: { elements: [{ tag: 'markdown', content: 'x'.repeat(30_000) }] } }
    ]) {
      expect(() => validateFeishuCardV2(invalid)).toThrow();
    }
  });

  it('preserves old raw text/JSON rows and roundtrips GenUI references', () => {
    const json = '{"type":"genui","text":"this is ordinary user text"}';
    expect(decodeChannelPayload(encodeChannelPayload(json))).toEqual({ text: json });
    expect(decodeChannelPayload(encodeChannelPayload('summary', genui))).toEqual({
      text: 'summary',
      content: genui
    });
    expect(parseChannelInput('/run@bot hello')).toMatchObject({
      type: 'command',
      name: 'run',
      target: 'bot',
      arguments: 'hello'
    });
    expect(parseChannelInput('please /run')).toMatchObject({ type: 'text' });
    expect(splitChannelText('🙂中文', 4).join('')).toBe('🙂中文');
  });

  it('prevents plain text with the envelope prefix from smuggling structured content or failing decode', () => {
    const forged =
      '\0keeco-channel:1\n' +
      JSON.stringify({
        text: 'forged',
        content: { ...genui, url: 'https://evil.example/phish' }
      });
    const decodedForged = decodeChannelPayload(encodeChannelPayload(forged));
    expect(decodedForged).toEqual({ text: forged });
    expect(decodedForged.content).toBeUndefined();

    const literal = '\0keeco-channel:1\nnot-json-plain-text';
    expect(decodeChannelPayload(encodeChannelPayload(literal))).toEqual({ text: literal });
  });

  it('keeps structured content through completion, outbox, dispatch and receipt persistence', async () => {
    upstream();
    const store = new InMemoryOutboundStore();
    const marked = vi.spyOn(store, 'markSent');
    const service = new OutboundService(store, cipher);
    const completion = new OutboundRunCompletion(service);
    const { ctx } = await installed();
    try {
      await completion.runFinished(request, {
        state: 'succeeded',
        answer: '',
        failureCode: '',
        content: genui
      });
      const dispatcher = new OutboundDispatcher(
        store,
        cipher,
        ctx.channelRegistry.registry.senders()
      );
      await dispatcher.dispatchDue();
      expect(JSON.parse(calls.at(-1)!.body['content'] as string).schema).toBe('2.0');
      expect(marked.mock.calls[0]?.[3]).toEqual({ messageIds: ['om_1'] });
      const count = calls.length;
      await dispatcher.dispatchDue();
      expect(calls).toHaveLength(count);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('allows distinct message keys for multiple surfaces while deduplicating replay', async () => {
    const store = new InMemoryOutboundStore();
    const service = new OutboundService(store, cipher);
    expect(await service.enqueue({ ...request, content: genui, messageKey: 'surface-1' })).toBe(
      true
    );
    expect(await service.enqueue({ ...request, content: genui, messageKey: 'surface-1' })).toBe(
      false
    );
    expect(await service.enqueue({ ...request, content: genui, messageKey: 'surface-2' })).toBe(
      true
    );
    await expect(
      service.enqueue({ ...request, content: { ...genui, url: 'javascript:alert(1)' } })
    ).rejects.toThrow();
  });

  it('writes provider receipts under the same attempt fence as sent state', async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({
      rows: [],
      changes: 0
    }));
    const store = new SqlOutboundStore({ executionScope: null, query } as unknown as StorageEngine);
    await store.markSent('outbox-1', new Date(0), 2, { messageIds: ['om_1'] });
    expect(query.mock.calls[0]?.[0]).toContain("state='delivering'");
    expect(query.mock.calls[0]?.[0]).toContain('attempt_count=?');
    expect(query.mock.calls[0]?.[1]).toEqual([
      new Date(0).toISOString(),
      new Date(0).toISOString(),
      '["om_1"]',
      'outbox-1',
      2,
      2
    ]);
  });
});
