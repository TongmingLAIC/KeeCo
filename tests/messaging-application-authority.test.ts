import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import {
  GrantChannelCredentialsReader,
  channelCredentialKey,
  channelRegistryPlugin,
  createCredentialBackedChannelPlugin,
  mergeMessagingConfiguration,
  type ChannelCredentialsView,
  type CaptureMessagingInstallation,
  InMemoryOutboundStore,
  OutboundDispatcher,
  OutboundService,
  InboundService,
  ChannelHostTokenSigner,
  type StartConversationRequest
} from '@keeco/channels';
import { createTelegramChannelAdapter } from '../packages/plugins/src/modules/telegram/channels.js';
import { telegramMessagingApplication } from '../packages/plugins/src/modules/telegram/messaging.js';
import { createWecomChannelAdapter } from '../packages/plugins/src/modules/wecom/channels.js';
import { createWechatChannelAdapter } from '../packages/plugins/src/modules/wechat/channels.js';
import { createDingtalkChannelAdapter } from '../packages/plugins/src/modules/dingtalk/channels.js';
import { createFeishuChannelAdapter } from '@keeco/plugins/feishu/channels';
import { registerChannelRoutes } from '../apps/api/src/channels.js';
import { registerChannelHostRoutes } from '../apps/api/src/channel-host.js';
import Fastify from 'fastify';

afterEach(() => vi.unstubAllGlobals());
const botToken = '12345:fixture-secret';
const grant = (provider: string): ChannelCredentialsView => ({
  provider,
  tenantId: 'owner',
  appId: provider === 'telegram' ? botToken : 'application',
  appSecret: 'fixture',
  verificationToken: 'webhook-fixture',
  encryptKey: '',
  botOpenId: 'fixturebot',
  groupMentions: false,
  timestampWindowSec: 300,
  agentId: 1
});
const delivery = (provider: string) => ({
  tenantId: 'owner',
  provider,
  accountId: provider === 'telegram' ? 'telegram-bot:12345' : 'application',
  providerConversation: 'user:1',
  text: 'test'
});
const creators = {
  wecom: createWecomChannelAdapter,
  wechat: createWechatChannelAdapter,
  dingtalk: createDingtalkChannelAdapter,
  telegram: createTelegramChannelAdapter,
  feishu: createFeishuChannelAdapter
};

it.each(Object.entries(creators))(
  '%s refuses a different tenant or application before any network effect',
  async (provider, create) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const adapter = create({ credentials: { resolve: async () => grant(provider) } });
    for (const mismatch of [{ tenantId: 'other' }, { accountId: 'other' }, { provider: 'other' }])
      await expect(adapter.sender!.send({ ...delivery(provider), ...mismatch })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  }
);

it('keeps application-defined credential fields and scopes reads to their owner and connection', async () => {
  const store = new InMemoryCredentialStore();
  for (const tenantId of ['owner', 'other'])
    await store.modifyRecord(tenantId, channelCredentialKey('example', 'connection'), () => ({
      workspace: tenantId,
      apiKey: 'fixture',
      tenantId: 'forged',
      provider: 'forged'
    }));
  const reader = new GrantChannelCredentialsReader(store);
  expect(
    await reader.resolve('example', { tenantId: 'owner', connectionId: 'connection' })
  ).toMatchObject({
    workspace: 'owner',
    apiKey: 'fixture',
    tenantId: 'owner',
    provider: 'example'
  });
  expect(
    await reader.resolve('example', { tenantId: 'other', connectionId: 'connection' })
  ).toMatchObject({ workspace: 'other', tenantId: 'other' });
  expect(
    await reader.resolve('example', { tenantId: 'missing', connectionId: 'connection' })
  ).toBeNull();
});

it('configures Telegram ingress and groups using the declared form and keeps identity stable across rotation', async () => {
  const store = new InMemoryCredentialStore();
  const payload = mergeMessagingConfiguration(
    telegramMessagingApplication,
    undefined,
    {
      appId: botToken,
      verificationToken: 'webhook-fixture',
      groupMentions: true,
      botOpenId: 'fixturebot'
    },
    (message) => new Error(message)
  );
  await store.modifyRecord('owner', channelCredentialKey('telegram'), () => payload);
  const reader = new GrantChannelCredentialsReader(store);
  const adapter = createTelegramChannelAdapter({ credentials: reader });
  const body = Buffer.from(
    JSON.stringify({
      update_id: 42,
      message: { from: { id: 1, is_bot: false }, chat: { id: 2, type: 'private' }, text: 'test' }
    })
  );
  const headers = { signature: 'webhook-fixture', timestamp: '', nonce: '', query: {} };
  const first = await adapter.decoder!.decode('', headers, body);
  await store.modifyRecord('owner', channelCredentialKey('telegram'), () => ({
    ...payload,
    appId: '12345:rotated-secret'
  }));
  const next = await adapter.decoder!.decode('', headers, body);
  expect(first.message!.accountId).toBe('telegram-bot:12345');
  expect(next.message!.accountId).toBe(first.message!.accountId);
  expect(JSON.stringify(next)).not.toContain('secret');
  expect(() =>
    mergeMessagingConfiguration(
      telegramMessagingApplication,
      undefined,
      { appId: botToken },
      (m) => new Error(m)
    )
  ).toThrow();
});

async function installed() {
  const ctx = new Context(),
    credentials = new InMemoryCredentialStore();
  await ctx.plugin(createCredentialsPlugin(credentials));
  await ctx.plugin(channelRegistryPlugin);
  await credentials.modifyRecord('owner', channelCredentialKey('telegram'), () =>
    grant('telegram')
  );
  let version = 1,
    enabled = true;
  const capture: CaptureMessagingInstallation = async (_provider, tenantId) => {
    if (!enabled) throw new Error('disabled');
    const selected = version;
    return Object.assign(
      async () => {
        if (!enabled || selected !== version) throw new Error('installation changed');
      },
      { key: tenantId + ':' + selected, installationId: 'installation' }
    );
  };
  const fiber = ctx.plugin(
    createCredentialBackedChannelPlugin(
      'telegram',
      (reader) => createTelegramChannelAdapter({ credentials: reader }),
      capture
    )
  );
  await fiber;
  return {
    ctx,
    credentials,
    fiber,
    capture,
    disable() {
      enabled = false;
    },
    enable() {
      enabled = true;
      version++;
    }
  };
}

it('rejects stale queued authorization after disable and re-enable, preserving credentials', async () => {
  const f = await installed();
  const store = new InMemoryOutboundStore();
  const cipher = {
    seal: async (b: Buffer) => b.toString('base64'),
    open: async (s: string) => Buffer.from(s, 'base64')
  };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    await new OutboundService(store, cipher).enqueue({
      ...delivery('telegram'),
      authorizationKey: 'owner:1',
      actor: { tenantId: 'owner', userId: 'user' },
      collaborationId: 'session',
      runId: 'run',
      kind: 'final_reply'
    });
    f.disable();
    f.enable();
    await new OutboundDispatcher(
      store,
      cipher,
      f.ctx.channelRegistry.registry.senders()
    ).dispatchDue();
    expect(fetch).not.toHaveBeenCalled();
    expect(await f.credentials.readRecord('owner', channelCredentialKey('telegram'))).toBeDefined();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it('pins out-of-process host callbacks and refuses replay under a reactivated installation', async () => {
  const f = await installed(),
    app = Fastify();
  const start = vi.fn(async (request: StartConversationRequest) => ({
    sessionId: request.sessionId,
    conversationId: 'run',
    created: true
  }));
  const tokens = new ChannelHostTokenSigner(Buffer.from('isolated-host-key-0123456789'), 60000);
  const inbound = new InboundService({
    identities: { resolveActor: async () => ({ tenantId: 'owner', userId: 'user' }) },
    conversations: { startConversation: start },
    launcher: null,
    completion: null,
    routes: null,
    outbound: null,
    statusNotice: false,
    admissionLimiter: null
  });
  registerChannelHostRoutes(app, {
    tokens,
    inbound,
    binder: null,
    limiter: null,
    captureInstallation: f.capture
  });
  const post = (authorizationKey?: string, installationId = 'installation') =>
    app.inject({
      method: 'POST',
      url: `/host/v1/channels/${installationId}/inbound`,
      headers: {
        authorization:
          'Bearer ' +
          tokens.issue({
            installationId,
            tenantId: 'owner',
            provider: 'telegram',
            accountId: 'telegram-bot:12345',
            ...(authorizationKey ? { authorizationKey } : {})
          }).token,
        'content-type': 'application/json',
        'idempotency-key': 'event'
      },
      payload: {
        message: {
          accountId: 'telegram-bot:12345',
          providerTenantId: 'telegram',
          providerEventId: 'event',
          providerConversation: '1',
          providerUserId: '1',
          text: 'hello'
        }
      }
    });
  try {
    expect((await post()).statusCode).toBe(403);
    expect((await post('owner:1', 'another-installation')).statusCode).toBe(403);
    expect((await post('owner:1')).statusCode).toBe(200);
    f.disable();
    expect((await post('owner:1')).statusCode).toBe(403);
    f.enable();
    expect((await post('owner:1')).statusCode).toBe(403);
    expect((await post('owner:2')).statusCode).toBe(200);
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
    await f.ctx.fiber.dispose();
  }
});

it.each(['disable', 'rotate', 'dispose'] as const)(
  'rechecks %s between message fragments',
  async (change) => {
    const f = await installed();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        if (change === 'disable') f.disable();
        if (change === 'rotate')
          await f.credentials.modifyRecord('owner', channelCredentialKey('telegram'), () => ({
            ...grant('telegram'),
            appId: '12345:rotated'
          }));
        if (change === 'dispose') void f.fiber.dispose();
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      })
    );
    try {
      await expect(
        f.ctx.channelRegistry.registry
          .sender('telegram')!
          .send({ ...delivery('telegram'), authorizationKey: 'owner:1', text: 'a'.repeat(8000) })
      ).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {
      await f.ctx.fiber.dispose();
    }
  }
);

it('routes two tenants through verified scoped callbacks and rejects ambiguous legacy callbacks', async () => {
  const f = await installed();
  const app = Fastify();
  const accepted: StartConversationRequest[] = [];
  await f.credentials.modifyRecord('other', channelCredentialKey('telegram'), () => ({
    ...grant('telegram'),
    tenantId: 'other',
    appId: '67890:other-secret',
    verificationToken: 'other-proof'
  }));
  const inbound = new InboundService({
    identities: {
      resolveActor: async (_p, _t, u) => ({ tenantId: u === '1' ? 'owner' : 'other', userId: u })
    },
    conversations: {
      startConversation: async (r) => {
        accepted.push(r);
        return { sessionId: r.sessionId, conversationId: r.commandId, created: true };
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
    registry: f.ctx.channelRegistry.registry,
    inbound,
    botLink: null,
    requireAdmin: async () => true
  });
  const send = (path: string, secret: string, user = 1) =>
    app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      payload: {
        update_id: 42,
        message: {
          from: { id: user, is_bot: false },
          chat: { id: user, type: 'private' },
          text: 'test'
        }
      }
    });
  try {
    expect((await send('/integrations/telegram/events', 'webhook-fixture')).statusCode).toBe(503);
    expect(
      (await send('/integrations/telegram/tenants/owner/events', 'webhook-fixture')).statusCode
    ).toBe(200);
    expect(
      (await send('/integrations/telegram/tenants/other/events', 'other-proof', 2)).statusCode
    ).toBe(200);
    expect(
      (await send('/integrations/telegram/tenants/other/events', 'webhook-fixture')).statusCode
    ).toBe(401);
    expect(accepted.map((r) => r.actor.tenantId)).toEqual(['owner', 'other']);
    f.disable();
    expect(
      (await send('/integrations/telegram/tenants/owner/events', 'webhook-fixture')).statusCode
    ).not.toBe(200);
  } finally {
    await app.close();
    await f.ctx.fiber.dispose();
  }
});

it.each(['disable', 'rotate', 'dispose'] as const)(
  'rejects %s during callback identity resolution before admitting a conversation',
  async (change) => {
    const f = await installed(),
      app = Fastify(),
      start = vi.fn();
    const inbound = new InboundService({
      identities: {
        resolveActor: async () => {
          if (change === 'disable') f.disable();
          if (change === 'rotate')
            await f.credentials.modifyRecord('owner', channelCredentialKey('telegram'), () => ({
              ...grant('telegram'),
              verificationToken: 'rotated'
            }));
          if (change === 'dispose') await f.fiber.dispose();
          return { tenantId: 'owner', userId: 'user' };
        }
      },
      conversations: { startConversation: start },
      launcher: null,
      completion: null,
      routes: null,
      outbound: null,
      statusNotice: false,
      admissionLimiter: null
    });
    registerChannelRoutes(app, {
      registry: f.ctx.channelRegistry.registry,
      inbound,
      botLink: null,
      requireAdmin: async () => true
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/integrations/telegram/tenants/owner/events',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'webhook-fixture'
        },
        payload: {
          update_id: 42,
          message: {
            from: { id: 1, is_bot: false },
            chat: { id: 1, type: 'private' },
            text: 'test'
          }
        }
      });
      expect(response.statusCode).toBe(503);
      expect(start).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await f.ctx.fiber.dispose();
    }
  }
);
