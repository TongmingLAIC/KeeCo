import { messagingWorld } from './helpers/messaging-world.js';
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The real HTTP route passes only the Telegram webhook secret header to the
 * adapter. Missing configuration and unsigned updates fail closed, while the
 * original message, binding and ignored-update boundaries remain intact.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const BOT_TOKEN = '12345:p19_batch39_dev_only_telegram_bot_token';
const WEBHOOK_SECRET = 'isolated_telegram_webhook_secret';

function updateBody(document: Record<string, unknown>): string {
  return JSON.stringify({ update_id: 4200, ...document });
}

describePg(
  'telegram authenticated channel callbacks over the credentials plane (PostgreSQL)',
  () => {
    it('requires the exact current secret header before bounded message and binding admission', async () => {
      const { built, pool, identity, testTenantId } = await messagingWorld(
        cleanup,
        'channel_telegram',
        'telegram'
      );
      await identity.createUser({
        email: 'member@example.com',
        displayName: 'Member',
        password: 'member-password-1'
      });

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'telegram'`);

      const message = updateBody({
        message: {
          message_id: 1,
          from: { id: 71, is_bot: false },
          chat: { id: 71, type: 'private' },
          text: 'hello from telegram'
        }
      });

      // Unconfigured: the registered adapter fails closed.
      const unconfigured = await built.app.inject({
        method: 'POST',
        url: '/integrations/telegram/events',
        headers: { 'content-type': 'application/json' },
        payload: message
      });
      expect(unconfigured.statusCode).toBe(503);
      expect((unconfigured.json() as { error: { code: string } }).error.code).toBe(
        'channel_event_unavailable'
      );

      await pool.query(
        `INSERT INTO channel_credentials
         (tenant_id, provider, app_id)
       VALUES ('${testTenantId}', 'telegram', $1)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET app_id = EXCLUDED.app_id`,
        [BOT_TOKEN]
      );

      const noSecret = await built.app.inject({
        method: 'POST',
        url: '/integrations/telegram/events',
        headers: { 'content-type': 'application/json' },
        payload: message
      });
      expect(noSecret.statusCode).toBe(503);
      await pool.query(
        `UPDATE channel_credentials SET verification_token=$1 WHERE provider='telegram'`,
        [WEBHOOK_SECRET]
      );
      for (const headers of [
        {},
        { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        { 'x-lark-signature': WEBHOOK_SECRET },
        { 'x-telegram-bot-api-secret-token': [WEBHOOK_SECRET, WEBHOOK_SECRET] }
      ]) {
        const refused = await built.app.inject({
          method: 'POST',
          url: '/integrations/telegram/events',
          headers: { 'content-type': 'application/json', ...headers },
          payload: message
        });
        expect(refused.statusCode).toBe(401);
      }

      // A verified private message reaches the unchanged identity authority.
      const admitted = await built.app.inject({
        method: 'POST',
        url: '/integrations/telegram/events',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET
        },
        payload: message
      });
      expect(admitted.statusCode).toBe(200);
      expect(admitted.json()).toMatchObject({
        accepted: true,
        status: 'ignored',
        reason: 'identity_unbound'
      });

      for (const payload of [
        updateBody({
          message: {
            from: { id: 71.5, is_bot: false },
            chat: { id: 71, type: 'private' },
            text: 'hello'
          }
        }),
        JSON.stringify({
          message: {
            from: { id: 71, is_bot: false },
            chat: { id: 71, type: 'private' },
            text: 'hello'
          }
        })
      ]) {
        const invalidIdentity = await built.app.inject({
          method: 'POST',
          url: '/integrations/telegram/events',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': WEBHOOK_SECRET
          },
          payload
        });
        expect(invalidIdentity.statusCode).toBe(400);
      }

      // A binding code is detected and reported bounded — the test profile
      // has no Redis, so the code store (and with it the binder) is unwired
      // and the branch keeps its legacy 503 (never acknowledged as bound).
      const binding = await built.app.inject({
        method: 'POST',
        url: '/integrations/telegram/events',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET
        },
        payload: updateBody({
          message: {
            message_id: 2,
            from: { id: 71, is_bot: false },
            chat: { id: 71, type: 'private' },
            text: '/start abcd'
          }
        })
      });
      expect(binding.statusCode).toBe(503);
      expect((binding.json() as { error: { code: string } }).error.code).toBe(
        'channel_binding_unavailable'
      );

      // A bot sender is ignored per legacy policy.
      const bot = await built.app.inject({
        method: 'POST',
        url: '/integrations/telegram/events',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET
        },
        payload: updateBody({
          message: {
            message_id: 3,
            from: { id: 72, is_bot: true },
            chat: { id: 72, type: 'private' },
            text: 'echo'
          }
        })
      });
      expect(bot.statusCode).toBe(200);
      expect(bot.json()).toMatchObject({
        accepted: true,
        status: 'ignored',
        reason: 'unsupported_update'
      });

      const rotatedSecret = 'rotated_telegram_webhook_secret';
      await pool.query(
        `UPDATE channel_credentials SET verification_token=$1 WHERE provider='telegram'`,
        [rotatedSecret]
      );
      for (const [secret, status] of [
        [WEBHOOK_SECRET, 401],
        [rotatedSecret, 200]
      ] as const) {
        const afterRotation = await built.app.inject({
          method: 'POST',
          url: '/integrations/telegram/events',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': secret
          },
          payload: message
        });
        expect(afterRotation.statusCode).toBe(status);
      }

      // Telegram has no console URL-verification surface in legacy: the echo
      // route stays 404 channel_not_registered.
      const verify = await built.app.inject({
        method: 'GET',
        url: '/integrations/events?provider=telegram'
      });
      expect(verify.statusCode).toBe(404);
      expect((verify.json() as { error: { code: string } }).error.code).toBe(
        'channel_not_registered'
      );

      await pool.query(`DELETE FROM channel_credentials WHERE provider = 'telegram'`);
    });
  }
);
