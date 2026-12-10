import { messagingIdentityPolicy as identityPolicy } from '@keeco/plugins/composition/messaging-applications';
import { randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { accountWorld, managementCookie } from './helpers/account-world.js';
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { postgresEngine } from '@keeco/storage';

import {
  ChannelBindingService,
  InMemoryChannelBindingCodeStore,
  SqlExternalIdentityBindingRepository
} from '@keeco/identity';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P19 batch 42: the P01 channel binding plane is wired end to end — issue
 * endpoint (real code over the session), webhook binding branch (real bind
 * through the decoded binding descriptor), and admission identity
 * resolution (bound sender passes the identity gate; P12 keeps the
 * conversation starter bounded). The test profile substitutes the in-memory
 * code store for the Redis one (the production composition requires Redis;
 * the Redis store itself is covered by its own integration suite).
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const tenantId = newEntityId();
const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const BOT_TOKEN = '12345:p19_batch42_dev_only_telegram_bot_token';

function updateBody(text: string): string {
  return JSON.stringify({
    update_id: 4400,
    message: {
      message_id: 1,
      from: { id: 710, is_bot: false },
      chat: { id: 710, type: 'private' },
      text
    }
  });
}

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  expect(typeof value).toBe('string');
  return value as string;
}

describePg('channel identity binding plane wired end to end (PostgreSQL)', () => {
  it('issues a code, binds through the webhook, rejects replay, and admits the identity gate', async () => {
    const webhookToken = randomBytes(32).toString('hex');
    const {
      pool,
      config: baseConfig,
      identity
    } = await accountWorld(cleanup, 'channel_binding', { runtime: { tenantId } });
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Binding test','organization','active') ON CONFLICT(id) DO NOTHING",
      [tenantId]
    );
    await identity.createUser({
      email: 'binding@example.com',
      displayName: 'Binding User',
      password: 'binding-password-1'
    });

    const credentialReader = {
      credentialById: async (tenantId: string, userId: string) => {
        const result = await pool.query(
          `SELECT id, tenant_id, status FROM identity_users WHERE id = $1 AND tenant_id = $2`,
          [userId, tenantId]
        );
        const row = result.rows[0];
        return row === undefined
          ? null
          : {
              userId: String(row['id']),
              tenantId: String(row['tenant_id']),
              status: String(row['status'])
            };
      }
    };
    const bindingService = new ChannelBindingService({
      identityPolicy,
      codes: new InMemoryChannelBindingCodeStore(),
      bindings: new SqlExternalIdentityBindingRepository(postgresEngine(pool, { detached: true })),
      users: credentialReader,
      audit: {
        record: async (entry) => {
          await pool.query(
            `INSERT INTO identity_audit_log
               (tenant_id, actor_user_id, action, resource_type, resource_id, payload, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, now())`,
            [
              entry.tenantId ?? '',
              entry.actorUserId ?? '',
              entry.action,
              entry.resourceType,
              entry.resourceId,
              JSON.stringify(entry.payload)
            ]
          );
        }
      }
    });
    const binder = {
      bindChannelIdentity: (
        provider: string,
        providerUserId: string,
        displayName: string,
        code: string,
        expectedTenantId?: string,
        assertActive?: () => Promise<void>
      ) =>
        bindingService.bind(
          provider,
          providerUserId,
          displayName,
          code,
          expectedTenantId,
          assertActive
        )
    };

    const config = configSchema.parse({
      ...baseConfig,
      // The model-gateway (credentials live encrypted in the database) — the
      // catalog routes this suite seeds through exist only with the master key.
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    });
    const built = await buildApp(config, {
      identity,
      channelBinder: binder,
      channelBindingIssuer: bindingService
    });
    cleanup.push(() => built.app.close());

    await pool.query(
      `INSERT INTO channel_credentials
         (tenant_id, provider, app_id, verification_token)
       VALUES ($2, 'telegram', $1, $3)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET app_id = EXCLUDED.app_id`,
      [BOT_TOKEN, tenantId, webhookToken]
    );

    // Sign in through the real login flow.
    const login = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'binding@example.com', password: 'binding-password-1' }
    });
    expect(login.statusCode).toBe(200);
    const cookie = sessionCookie(login);
    const activated = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/active',
      headers: { cookie },
      payload: { surface: 'app', tenantId }
    });
    expect(activated.statusCode, activated.body).toBe(200);

    // Unified conversation admission pins a model binding at ACCEPT time (the
    // model authority is part of admission, not just execution), and the
    // channel lane's service actor resolves the tenant-shared default — the
    // workspace default. Seed exactly that: grant the catalog-admin role this
    // seeding needs, then publish ONE ownerless enabled provider+model.
    const adminRow = await pool.query<{ id: string }>(
      `SELECT id FROM identity_users WHERE tenant_id = $1 AND email = 'binding@example.com'`,
      [tenantId]
    );
    const adminId = adminRow.rows[0]?.id;
    if (!adminId) throw new Error('binding user missing');
    await pool.query(`UPDATE identity_users SET roles = '["tenant_admin"]'::jsonb WHERE id = $1`, [
      adminId
    ]);
    await pool.query(
      `INSERT INTO identity_user_roles (user_id, role_id)
       SELECT $1, r.id FROM identity_roles r WHERE r.code = 'tenant_admin'
       ON CONFLICT DO NOTHING`,
      [adminId]
    );
    const adminCookie = await managementCookie(built.app, cookie, 'binding-password-1', tenantId);
    const applicationHeaders = {
      cookie: adminCookie,
      origin: 'http://localhost',
      'x-keeco-credential-audience': 'management'
    };
    const installation = await built.app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/builtins/telegram/install',
      headers: applicationHeaders,
      payload: {}
    });
    expect(installation.statusCode, installation.body).toBe(200);
    const enabled = await built.app.inject({
      method: 'POST',
      url: `/api/v1/standard-plugins/installations/${installation.json().id}/enable`,
      headers: applicationHeaders,
      payload: { expectedControlVersion: installation.json().controlVersion }
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    const seedProvider = await built.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' },
      payload: {
        providerKey: 'binding-seed',
        name: 'Binding Seed',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'fixture-key'
      }
    });
    expect(seedProvider.statusCode, seedProvider.body).toBe(201);
    const seedModel = await built.app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' },
      payload: {
        providerId: seedProvider.json().data.id,
        modelId: 'binding-default',
        upstreamModelId: 'binding-upstream',
        name: 'Binding Default'
      }
    });
    expect(seedModel.statusCode, seedModel.body).toBe(201);
    const modelCatalogId = seedModel.json().data.id;
    const management = { cookie: adminCookie, 'x-keeco-credential-audience': 'management' };
    const grant = await built.app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers: management,
      payload: { modelCatalogId, scope: 'tenant', subjectId: tenantId }
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const preferred = await built.app.inject({
      method: 'POST',
      url: '/api/v1/models/catalog-default',
      headers: management,
      payload: { modelCatalogId }
    });
    expect(preferred.statusCode, preferred.body).toBe(200);

    // Issue a single-use, ten-minute code (legacy wire contract).
    const issue = await built.app.inject({
      method: 'POST',
      url: '/api/self/v1/channel-bindings/issue',
      headers: { cookie },
      payload: { provider: 'telegram' }
    });
    expect(issue.statusCode).toBe(200);
    const issued = issue.json() as { provider: string; code: string; expiresInSeconds: number };
    expect(issued.provider).toBe('telegram');
    expect(issued.code).toMatch(/^[0-9a-f]{10}$/);
    expect(issued.expiresInSeconds).toBe(600);

    // Enterprise providers never issue codes through this surface.
    const enterprise = await built.app.inject({
      method: 'POST',
      url: '/api/self/v1/channel-bindings/issue',
      headers: { cookie },
      payload: { provider: 'feishu' }
    });
    expect(enterprise.statusCode).toBe(400);
    expect((enterprise.json() as { error: { code: string } }).error.code).toBe(
      'channel_binding_invalid'
    );

    // The unbound sender is ignored by the (now wired) identity gate.
    const unbound = await built.app.inject({
      method: 'POST',
      url: '/integrations/telegram/events',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookToken
      },
      payload: updateBody('hello before binding')
    });
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect(unbound.json()).toMatchObject({ status: 'ignored', reason: 'identity_unbound' });

    // Send the code to the bot: the webhook binding branch binds it.
    const bound = await built.app.inject({
      method: 'POST',
      url: '/integrations/telegram/events',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookToken
      },
      payload: updateBody(`/start ${issued.code}`)
    });
    expect(bound.statusCode).toBe(200);
    expect(bound.json()).toMatchObject({ accepted: true, provider: 'telegram', status: 'bound' });

    // The code is single-use: replay is rejected, not double-bound.
    const replay = await built.app.inject({
      method: 'POST',
      url: '/integrations/telegram/events',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookToken
      },
      payload: updateBody(`/start ${issued.code}`)
    });
    expect(replay.statusCode).toBe(400);
    expect((replay.json() as { error: { code: string } }).error.code).toBe(
      'channel_binding_rejected'
    );

    // The bound sender passes the identity gate and P12 admits into a real
    // conversation: the channel session is the collaboration id, the run is
    // the conversation id, and a provider redelivery (same message id) is an
    // exact command replay — same run, created=false.
    const admitted = await built.app.inject({
      method: 'POST',
      url: '/integrations/telegram/events',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookToken
      },
      payload: updateBody('hello after binding')
    });
    expect(admitted.statusCode, admitted.body).toBe(200);
    expect(admitted.json()).toMatchObject({
      accepted: true,
      status: 'admitted',
      created: true
    });
    const admission = admitted.json() as {
      sessionId: string;
      conversationId: string;
    };
    expect(admission.sessionId.startsWith('channel-session-')).toBe(true);
    expect(admission.conversationId.length).toBeGreaterThan(0);

    const redelivery = await built.app.inject({
      method: 'POST',
      url: '/integrations/telegram/events',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookToken
      },
      payload: updateBody('hello after binding')
    });
    expect(redelivery.statusCode).toBe(200);
    expect(redelivery.json()).toMatchObject({
      accepted: true,
      status: 'admitted',
      created: false,
      sessionId: admission.sessionId,
      conversationId: admission.conversationId
    });

    // The bind was audited within the issuing tenant's scope.
    const audit = await pool.query(
      `SELECT action, tenant_id, actor_user_id FROM identity_audit_log
       WHERE action = 'identity.channel_binding.bind' AND resource_id = 'telegram:710'
       ORDER BY created_at DESC LIMIT 1`
    );
    expect(audit.rows[0]).toBeDefined();
    expect(String(audit.rows[0]['tenant_id'])).toBe(tenantId);
  });
});
