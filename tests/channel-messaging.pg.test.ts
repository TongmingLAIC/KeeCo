import {
  OutboundDispatcher,
  OutboundService,
  SqlOutboundStore,
  channelRegistryPlugin,
  createCredentialBackedChannelPlugin,
  writeChannelGrant,
  type OutboundCipher
} from '@keeco/channels';
import { loadConfig } from '@keeco/config';
import { Context } from '@keeco/cordis';
import { SqlCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import { createFeishuChannelAdapter } from '@keeco/plugins/feishu/channels';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { createPool, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

describePg('structured channel messages with PostgreSQL credentials and receipts', () => {
  it('migrates an isolated schema, reloads a queued v2 card and persists its provider ID', async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `channel_content_${randomBytes(6).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const ctx = new Context();
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const posted: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posted.push(body);
      return new Response(
        JSON.stringify(
          'app_id' in body
            ? { code: 0, tenant_access_token: 'test-token' }
            : { code: 0, data: { message_id: 'om_persisted' } }
        ),
        { status: 200 }
      );
    });
    try {
      await migrateTestSchema(pool, schema);
      const credentials = new SqlCredentialStore(postgresIsolatedEngine(pool), box);
      await writeChannelGrant(credentials, 'tenant', 'feishu', {
        appId: 'app',
        appSecret: 'test-secret',
        verificationToken: 'verify',
        encryptKey: '',
        botOpenId: '',
        groupMentions: false,
        timestampWindowSec: 300,
        agentId: 0
      });
      await ctx.plugin(createCredentialsPlugin(credentials));
      await ctx.plugin(channelRegistryPlugin);
      await ctx.plugin(
        createCredentialBackedChannelPlugin('feishu', (reader) =>
          createFeishuChannelAdapter({ credentials: reader })
        )
      );
      const cipher: OutboundCipher = {
        seal: async (value, aad) => box.encrypt(value.toString('utf8'), aad),
        open: async (value, aad) => Buffer.from(box.decrypt(value, aad))
      };
      const request = {
        actor: { tenantId: 'tenant', userId: 'owner' },
        collaborationId: 'session',
        runId: 'run',
        provider: 'feishu' as const,
        accountId: 'app',
        providerConversation: 'chat:room',
        kind: 'final_reply' as const,
        text: '结果摘要',
        content: {
          type: 'card' as const,
          format: 'feishu-card-2.0' as const,
          fallbackText: '结果摘要',
          card: {
            schema: '2.0' as const,
            body: { elements: [{ tag: 'markdown', content: '**完成**' }] }
          }
        }
      };
      const service = new OutboundService(
        new SqlOutboundStore(postgresEngine(pool, { detached: true })),
        cipher
      );
      expect(await service.enqueue(request)).toBe(true);
      // A fresh dispatcher/store opens the persisted payload, not the original JS object.
      const dispatcher = new OutboundDispatcher(
        new SqlOutboundStore(postgresEngine(pool, { detached: true })),
        cipher,
        ctx.channelRegistry.registry.senders()
      );
      await dispatcher.dispatchDue();
      expect(JSON.parse(posted.at(-1)!['content'] as string)).toEqual(request.content.card);
      const saved = await pool.query(
        'SELECT state, provider_message_ids, payload_ciphertext FROM channel_outbound_messages'
      );
      expect(saved.rows[0]).toMatchObject({
        state: 'sent',
        provider_message_ids: ['om_persisted']
      });
      expect(saved.rows[0]['payload_ciphertext']).not.toContain('完成');
      expect(await service.enqueue(request)).toBe(false);
      await dispatcher.dispatchDue();
      expect(posted).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      await ctx.fiber.dispose();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }, 30_000);
});
