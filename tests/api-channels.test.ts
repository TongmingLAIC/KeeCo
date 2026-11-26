import { accountWorld, managementCookie } from './helpers/account-world.js';

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { configSchema } from '@keeco/config';

import {
  ChannelError,
  InboundService,
  ChannelHostTokenSigner,
  ChannelRateLimitError,
  type ChannelAdapter,
  type ChannelDecodeOutcome,
  type ChannelEventDecoder,
  type ChannelEventVerifier,
  type ChannelHostClaims,
  type InboundMessage
} from '@keeco/channels';

import { buildApp } from '../apps/api/src/app.js';
import { registerChannelHostRoutes } from '../apps/api/src/channel-host.js';

/**
 * P15 batch 3 wiring: provider webhooks, the admin bot-link and the channel
 * Host callback. Adapters/ports arrive through buildApp test seams; the
 * production profile keeps them unwired (bounded 503/404, never faked).
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const hostKey = Buffer.from('channel-host-test-key-0123456789', 'utf8');
const signer = new ChannelHostTokenSigner(hostKey, 60_000);

function claims(overrides: Partial<ChannelHostClaims> = {}): ChannelHostClaims {
  return {
    installationId: 'ins-1',
    provider: 'feishu',
    accountId: 'acc-1',
    tenantId: '',
    ...overrides
  };
}

function inboundMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    provider: 'feishu',
    accountId: 'acc-1',
    providerTenantId: 'pt-1',
    providerEventId: 'evt-1',
    providerConversation: 'conv-1',
    providerUserId: 'pu-1',
    text: 'hello',
    ...overrides
  };
}

type BuildOptions = NonNullable<Parameters<typeof buildApp>[1]>;

async function appWith(options: BuildOptions = {}, channels = false): Promise<FastifyInstance> {
  // Transport contract tests use explicit ports. The production composition is
  // tested separately below and always requires an installed application.
  if (channels) {
    const app = Fastify();
    const inbound = new InboundService({
      identities: options.channelIdentities ?? {
        resolveActor: async () => {
          throw new ChannelError('channel_unavailable', 'unavailable');
        }
      },
      conversations: options.channelConversations ?? {
        startConversation: async () => {
          throw new ChannelError('channel_unavailable', 'unavailable');
        }
      },
      launcher: null,
      completion: null,
      routes: null,
      outbound: null,
      statusNotice: false,
      admissionLimiter: options.channelAdmissionLimiter ?? null
    });
    registerChannelHostRoutes(app, {
      tokens: signer,
      inbound,
      binder: options.channelBinder ?? null,
      limiter: options.channelAdmissionLimiter ?? null
    });
    cleanup.push(() => app.close());
    return app;
  }
  const built = await buildApp(
    configSchema.parse({
      logging: { level: 'silent' },
      ...(channels ? { channels: { hostTokenKey: hostKey.toString('base64') } } : {})
    }),
    options
  );
  cleanup.push(() => built.app.close());
  return built.app;
}

/**
 * Round 23: the admin-guarded bot-link route is judged by the PG-backed
 * authorization plane inside buildApp (directory bindings are the sole
 * authority). The injected identity is still the memory service (sessions),
 * so the subject must be mirrored into the directory the app reads — the
 * same pattern as the other admin-surface wiring tests.
 */
const databaseConfigPath = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfigPath) ? describe : describe.skip;

async function appWithPgIdentity(options: BuildOptions = {}, roles: string[] = ['member']) {
  const { app, config, identity, accounts } = await accountWorld(cleanup, 'channels', {}, options);
  const email = 'channel@example.com';
  await identity.createUser({ email, displayName: 'Member', password: 'member-password-1', roles });
  const login = await accounts.login({
    email,
    password: 'member-password-1',
    ip: null,
    userAgent: null
  });
  if (!login) throw new Error('test login failed');
  const use = `${config.identity.cookieName}=${login.token}`;
  const cookie = roles.some((role) => role === 'tenant_admin' || role === 'system_admin')
    ? await managementCookie(app, use, 'member-password-1', 'local')
    : use;
  return { server: app, cookie };
}

const stubDecoder = (behave: (body: Buffer) => Promise<ChannelDecodeOutcome>): ChannelAdapter => ({
  provider: 'feishu',
  decoder: { decode: (_hostname, _headers, body) => behave(body) }
});

const admittedSeams: BuildOptions = {
  channelIdentities: {
    resolveActor: () => Promise.resolve({ tenantId: 't1', userId: 'u1' })
  },
  channelConversations: {
    startConversation: (request) =>
      Promise.resolve({
        sessionId: request.sessionId,
        conversationId: 'run-1',
        created: true
      })
  }
};

describe('channel webhooks', () => {
  it('rejects unregistered providers before any decode side effect', async () => {
    const server = await appWith();
    for (const url of [
      '/integrations/feishu/events',
      '/integrations/telegram/events',
      '/integrations/nope/events'
    ]) {
      const response = await server.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ hello: 'world' })
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'channel_not_registered' } });
    }
  });

  it('answers challenge, ignored and admitted outcomes with the legacy wire', async () => {
    const outcome: { current: ChannelDecodeOutcome } = {
      current: { challenge: 'ch-1' }
    };
    const server = await appWith({
      channelAdapters: [stubDecoder(() => Promise.resolve(outcome.current))],
      ...admittedSeams
    });
    const challenge = await server.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      headers: { 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(challenge.statusCode).toBe(200);
    expect(challenge.json()).toEqual({ challenge: 'ch-1' });

    outcome.current = { ignored: 'not_a_message' };
    const ignored = await server.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      headers: { 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(ignored.json()).toEqual({
      accepted: true,
      provider: 'feishu',
      status: 'ignored',
      reason: 'not_a_message'
    });

    outcome.current = { message: inboundMessage() };
    const admitted = await server.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      headers: { 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(admitted.statusCode).toBe(200);
    expect(admitted.json()).toMatchObject({
      accepted: true,
      provider: 'feishu',
      eventId: 'evt-1',
      status: 'admitted',
      conversationId: 'run-1',
      created: true
    });
  });

  it('maps decode and admission failures to the legacy error surface', async () => {
    const mode: {
      current: 'unauthorized' | 'credentials' | 'garbage' | 'unbound' | 'limited' | 'down';
    } = {
      current: 'unauthorized'
    };
    const server = await appWith({
      channelAdapters: [
        stubDecoder(() => {
          if (mode.current === 'unauthorized')
            return Promise.reject(
              new ChannelError(
                'channel_event_unauthorized',
                'messaging: event authentication failed'
              )
            );
          if (mode.current === 'credentials')
            return Promise.reject(
              new ChannelError(
                'channel_event_credentials',
                'messaging: event credentials unavailable'
              )
            );
          if (mode.current === 'garbage') return Promise.reject(new Error('bad payload'));
          return Promise.resolve({ message: inboundMessage() });
        })
      ],
      channelIdentities: {
        resolveActor: () =>
          mode.current === 'unbound'
            ? Promise.reject(
                new ChannelError(
                  'channel_identity_unbound',
                  'messaging: channel identity is not bound'
                )
              )
            : Promise.resolve({ tenantId: 't1', userId: 'u1' })
      },
      channelConversations: {
        startConversation: () =>
          mode.current === 'down'
            ? Promise.reject(
                new ChannelError('channel_unavailable', 'messaging: channel is unavailable')
              )
            : Promise.resolve({ sessionId: 's', conversationId: 'r', created: true })
      },
      channelAdmissionLimiter: {
        allowChannelInbound: () =>
          mode.current === 'limited'
            ? Promise.reject(new ChannelRateLimitError(30_000))
            : Promise.resolve()
      }
    });
    const post = () =>
      server.inject({
        method: 'POST',
        url: '/integrations/feishu/events',
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });

    mode.current = 'unauthorized';
    expect((await post()).statusCode).toBe(401);
    expect((await post()).json()).toMatchObject({ error: { code: 'channel_event_unauthorized' } });
    mode.current = 'credentials';
    expect((await post()).statusCode).toBe(503);
    expect((await post()).json()).toMatchObject({ error: { code: 'channel_event_unavailable' } });
    mode.current = 'garbage';
    expect((await post()).statusCode).toBe(400);
    expect((await post()).json()).toMatchObject({ error: { code: 'invalid_channel_event' } });
    mode.current = 'unbound';
    const unbound = await post();
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toMatchObject({
      accepted: true,
      status: 'ignored',
      reason: 'identity_unbound',
      eventId: 'evt-1'
    });
    mode.current = 'limited';
    const limited = await post();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'channel_rate_limited' } });
    expect(limited.headers['retry-after']).toBe('30');
    mode.current = 'down';
    expect((await post()).statusCode).toBe(503);
    expect((await post()).json()).toMatchObject({
      error: { code: 'channel_admission_unavailable' }
    });

    const empty = await server.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      headers: { 'content-type': 'application/json' }
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ error: { code: 'invalid_channel_event' } });
  });

  it('serves the verification echo only for registered verifiers', async () => {
    const ok: { current: boolean } = { current: true };
    const verifier: ChannelEventDecoder & ChannelEventVerifier = {
      decode: () => Promise.resolve({ ignored: 'x' }),
      verify: () => Promise.resolve({ echo: 'echo-str', ok: ok.current })
    };
    const server = await appWith({
      channelAdapters: [
        { provider: 'wecom', decoder: verifier },
        { provider: 'feishu', decoder: { decode: () => Promise.resolve({ ignored: 'x' }) } }
      ]
    });
    const echo = await server.inject({ url: '/integrations/events?provider=wecom' });
    expect(echo.statusCode).toBe(200);
    expect(echo.body).toBe('echo-str');
    ok.current = false;
    const denied = await server.inject({ url: '/integrations/events?provider=wecom' });
    expect(denied.statusCode).toBe(401);
    expect((await server.inject({ url: '/integrations/events?provider=feishu' })).statusCode).toBe(
      404
    );
    expect((await server.inject({ url: '/integrations/events?provider=nope' })).statusCode).toBe(
      404
    );
  });
});

describePg('bot-link route admin guard (PostgreSQL directory)', () => {
  it('guards the bot-link route: anonymous 401, member 403, unwired 503, wired 200', async () => {
    const anonymous = await appWithPgIdentity();
    expect(
      (await anonymous.server.inject({ url: '/api/center/v1/integrations/feishu/bot-link' }))
        .statusCode
    ).toBe(401);

    const member = await appWithPgIdentity();
    const denied = await member.server.inject({
      url: '/api/center/v1/integrations/feishu/bot-link',
      headers: { cookie: member.cookie }
    });
    expect(denied.statusCode).toBe(403);

    const admin = await appWithPgIdentity({}, ['tenant_admin']);
    const unwired = await admin.server.inject({
      url: '/api/center/v1/integrations/feishu/bot-link',
      headers: { cookie: admin.cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(unwired.statusCode).toBe(503);
    expect(unwired.json()).toMatchObject({ error: { code: 'channel_bot_link_unavailable' } });

    const wired = await appWithPgIdentity(
      {
        channelBotLink: {
          botLink: (_provider, hostname) =>
            Promise.resolve({
              appId: 'cli_1',
              botOpenId: '',
              link: `https://applink.feishu.cn/client/bot/open?appId=cli_1&host=${hostname}`
            })
        }
      },
      ['tenant_admin']
    );
    const linked = await wired.server.inject({
      url: '/api/center/v1/integrations/feishu/bot-link',
      headers: {
        cookie: wired.cookie,
        'x-keeco-credential-audience': 'management',
        host: 'deck.example.com'
      }
    });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ appId: 'cli_1', botOpenId: '' });
  });
});

describe('channel host callback', () => {
  function hostPost(
    server: FastifyInstance,
    overrides: {
      installation?: string;
      token?: string;
      key?: string;
      body?: unknown;
    } = {}
  ) {
    const token = overrides.token ?? signer.issue(claims()).token;
    return server.inject({
      method: 'POST',
      url: `/host/v1/channels/${overrides.installation ?? 'ins-1'}/inbound`,
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': overrides.key ?? 'evt-1',
        'content-type': 'application/json'
      },
      payload: JSON.stringify(
        overrides.body ?? {
          message: {
            accountId: 'acc-1',
            providerTenantId: 'pt-1',
            providerEventId: 'evt-1',
            providerConversation: 'conv-1',
            providerUserId: 'pu-1',
            text: 'hi'
          }
        }
      )
    });
  }

  it('stays unmounted without channels config', async () => {
    const server = await appWith();
    expect((await hostPost(server)).statusCode).toBe(404);
  });

  it('production composition rejects a signed host token without an active installation', async () => {
    const built = await buildApp(
      configSchema.parse({
        logging: { level: 'silent' },
        channels: { hostTokenKey: hostKey.toString('base64') }
      }),
      admittedSeams
    );
    cleanup.push(() => built.app.close());
    const response = await hostPost(built.app, {
      token: signer.issue(claims({ tenantId: 't1', authorizationKey: 'ins-1:1:host' })).token
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: 'denied' });
  });

  it('enforces bearer token, installation match and the idempotency key', async () => {
    const server = await appWith({}, true);
    const noAuth = await server.inject({
      method: 'POST',
      url: '/host/v1/channels/ins-1/inbound',
      headers: { 'idempotency-key': 'evt-1', 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toEqual({ code: 'denied' });

    expect((await hostPost(server, { token: 'garbage' })).statusCode).toBe(401);
    expect((await hostPost(server, { installation: 'ins-2' })).statusCode).toBe(404);
    expect((await hostPost(server, { installation: 'ins-2' })).json()).toEqual({
      code: 'not_found'
    });
    expect((await hostPost(server, { key: '' })).statusCode).toBe(400);
    expect((await hostPost(server, { key: ' evt-1' })).statusCode).toBe(400);
  });

  it('strictly validates the envelope: message⊕binding, known fields only', async () => {
    const server = await appWith({}, true);
    for (const body of [
      {},
      { message: {}, binding: {} },
      { message: {}, extra: true },
      { message: { accountId: 'acc-1', bogus: 'x' } },
      { message: { accountId: 42 } },
      'garbage'
    ]) {
      const response = await hostPost(server, { body });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ code: 'invalid_request' });
    }
  });

  it('rejects message identity mismatches (accountId / eventId≠key / invalid)', async () => {
    const server = await appWith({ ...admittedSeams }, true);
    const base = {
      accountId: 'acc-1',
      providerTenantId: 'pt-1',
      providerEventId: 'evt-1',
      providerConversation: 'conv-1',
      providerUserId: 'pu-1',
      text: 'hi'
    };
    expect(
      (await hostPost(server, { body: { message: { ...base, accountId: 'acc-2' } } })).statusCode
    ).toBe(400);
    expect(
      (await hostPost(server, { body: { message: { ...base, providerEventId: 'evt-2' } } }))
        .statusCode
    ).toBe(400);
    expect((await hostPost(server, { body: { message: { ...base, text: '' } } })).statusCode).toBe(
      400
    );
  });

  it('admits messages: accepted / duplicate / ignored / denied', async () => {
    const created: { current: boolean } = { current: true };
    const mode: { current: 'ok' | 'unbound' | 'other-tenant' } = { current: 'ok' };
    const server = await appWith(
      {
        channelIdentities: {
          resolveActor: () => {
            if (mode.current === 'unbound')
              return Promise.reject(
                new ChannelError(
                  'channel_identity_unbound',
                  'messaging: channel identity is not bound'
                )
              );
            return Promise.resolve({
              tenantId: mode.current === 'other-tenant' ? 't2' : 't1',
              userId: 'u1'
            });
          }
        },
        channelConversations: {
          startConversation: (request) =>
            Promise.resolve({
              sessionId: request.sessionId,
              conversationId: 'run-1',
              created: created.current
            })
        }
      },
      true
    );
    expect((await hostPost(server)).json()).toEqual({ status: 'accepted' });
    created.current = false;
    expect((await hostPost(server)).json()).toEqual({ status: 'duplicate' });
    mode.current = 'unbound';
    const unbound = await hostPost(server);
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toEqual({ status: 'ignored' });
    // Host-signed tenant restriction: the token tenant must match the actor.
    mode.current = 'other-tenant';
    const denied = await hostPost(server, {
      token: signer.issue(claims({ tenantId: 't1' })).token
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ code: 'denied' });
  });

  it('runs the binding flow: unwired 503, limiter 429, binder 400, accepted 200', async () => {
    const binding = {
      binding: { providerUserId: 'pu-1', providerTenantId: 'pt-1', code: 'ABC123' }
    };
    const unwired = await appWith({}, true);
    expect((await hostPost(unwired, { body: binding })).statusCode).toBe(503);
    expect((await hostPost(unwired, { body: binding })).json()).toEqual({ code: 'unavailable' });

    const state: { mode: 'ok' | 'limited' | 'rejected'; calls: string[][] } = {
      mode: 'ok',
      calls: []
    };
    const server = await appWith(
      {
        channelAdmissionLimiter: {
          allowChannelInbound: () =>
            state.mode === 'limited'
              ? Promise.reject(new ChannelRateLimitError(null))
              : Promise.resolve()
        },
        channelBinder: {
          bindChannelIdentity: (provider, providerUserId, displayName, code) => {
            state.calls.push([provider, providerUserId, displayName, code]);
            return state.mode === 'rejected'
              ? Promise.reject(new Error('bad_code'))
              : Promise.resolve();
          }
        }
      },
      true
    );
    // Scoped host capabilities preserve their tenant restriction when binding.
    expect(
      (
        await hostPost(server, {
          body: binding,
          token: signer.issue(claims({ tenantId: 't1' })).token
        })
      ).statusCode
    ).toBe(200);
    // Code shape bounds: 4..16 chars.
    expect(
      (await hostPost(server, { body: { binding: { providerUserId: 'pu-1', code: 'abc' } } }))
        .statusCode
    ).toBe(400);
    state.mode = 'limited';
    expect((await hostPost(server, { body: binding })).statusCode).toBe(429);
    expect((await hostPost(server, { body: binding })).json()).toEqual({ code: 'rate_limited' });
    state.mode = 'rejected';
    const rejected = await hostPost(server, { body: binding });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({ code: 'binding_rejected' });
    state.mode = 'ok';
    expect((await hostPost(server, { body: binding })).json()).toEqual({ status: 'accepted' });
    // Legacy passes the provider user id as the display name too (the
    // rejected attempt above also reached the binder).
    expect(state.calls).toEqual([
      ['feishu', 'pu-1', 'pu-1', 'ABC123'],
      ['feishu', 'pu-1', 'pu-1', 'ABC123'],
      ['feishu', 'pu-1', 'pu-1', 'ABC123']
    ]);
  });
});
