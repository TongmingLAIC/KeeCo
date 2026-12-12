import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  OutboundService,
  SqlOutboundStore,
  SqlRunCompletionRouteStore,
  migrateChannelAccounts,
  channelRoutingIdentity,
  outboundAad,
  stableChannelId
} from '@keeco/channels';
import { canonicalTelegramAccount } from '../packages/plugins/src/modules/telegram/account.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
it.skipIf(!existsSync(configPath)).each(['', 'installation:3:host'])(
  'seals historical account tokens and preserves routing with authorization %s',
  async (authorizationKey) => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated PostgreSQL required');
    const schema = 'messaging_account_' + randomBytes(6).toString('hex');
    const pool = createPool({ ...config.database, schema }, () => {});
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const cipher = {
      seal: async (b: Buffer, aad: Buffer) => box.encrypt(b.toString('utf8'), aad),
      open: async (s: string, aad: Buffer) => Buffer.from(box.decrypt(s, aad))
    };
    const token = '12345:historical-secret',
      safe = 'telegram-bot:12345',
      now = new Date();
    const request = {
      actor: { tenantId: 'tenant', userId: 'user' },
      collaborationId: 'session',
      runId: 'run',
      provider: 'telegram',
      accountId: token,
      providerConversation: '42',
      kind: 'final_reply' as const,
      text: 'private-reply',
      ...(authorizationKey ? { authorizationKey } : {})
    };
    try {
      await migrateTestSchema(pool, schema);
      await new SqlRunCompletionRouteStore(postgresEngine(pool, { detached: true })).register({
        runId: 'run',
        tenantId: 'tenant',
        userId: 'user',
        collaborationId: 'session',
        provider: 'telegram',
        accountId: token,
        providerConversation: '42',
        state: 'pending',
        ...(authorizationKey ? { authorizationKey } : {}),
        nextCheckAt: now,
        fenceToken: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null
      });
      await new OutboundService(
        new SqlOutboundStore(postgresEngine(pool, { detached: true })),
        cipher
      ).enqueue(request);
      const before = (await pool.query('SELECT * FROM channel_outbound_messages')).rows[0];
      const migrations = [{ provider: 'telegram', canonicalize: canonicalTelegramAccount }];
      await migrateChannelAccounts(pool, cipher, migrations);
      await migrateChannelAccounts(pool, cipher, migrations);
      const after = (await pool.query('SELECT * FROM channel_outbound_messages')).rows[0];
      expect(after).toMatchObject({
        id: before.id,
        run_id: before.run_id,
        delivery_key: before.delivery_key,
        account_id: safe,
        authorization_key: authorizationKey
      });
      const opened = await cipher.open(
        after.payload_ciphertext,
        outboundAad({
          ...request,
          tenantId: 'tenant',
          accountId: safe,
          deliveryKey: after.delivery_key
        })
      );
      expect(opened.toString()).toContain('private-reply');
      const rows = await pool.query('SELECT * FROM channel_account_history');
      expect(JSON.stringify(rows.rows)).not.toContain(token);
      expect(
        (await pool.query('SELECT account_id FROM channel_run_completion_routes')).rows[0]
          .account_id
      ).toBe(safe);
      const identity = channelRoutingIdentity(pool, cipher);
      const recovered = await identity({
        tenantId: 'tenant',
        userId: 'user',
        provider: 'telegram',
        accountId: safe,
        providerConversation: '42'
      });
      expect(
        stableChannelId(
          'channel-session-',
          'telegram',
          recovered,
          'telegram',
          '42',
          'tenant',
          'user'
        )
      ).toBe(
        stableChannelId('channel-session-', 'telegram', token, 'telegram', '42', 'tenant', 'user')
      );
      expect(
        await identity({
          tenantId: 'another',
          userId: 'user',
          provider: 'telegram',
          accountId: safe,
          providerConversation: '42'
        })
      ).toBe(safe);
      expect(
        await new OutboundService(
          new SqlOutboundStore(postgresEngine(pool, { detached: true })),
          cipher,
          {
            routingIdentity: identity
          }
        ).enqueue({ ...request, accountId: safe })
      ).toBe(false);
      expect(canonicalTelegramAccount('12345:rotated')).toBe(safe);
      // New applications persist through the same host protocol; the database has no brand enum.
      expect(
        await new OutboundService(
          new SqlOutboundStore(postgresEngine(pool, { detached: true })),
          cipher
        ).enqueue({
          ...request,
          runId: 'new-run',
          provider: 'example-chat',
          accountId: 'public-account',
          authorizationKey: 'installation:1'
        })
      ).toBe(true);
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30000
);
