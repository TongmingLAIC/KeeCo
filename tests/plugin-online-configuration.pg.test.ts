import { channelCredentialKey, GrantChannelCredentialsReader } from '@keeco/channels';
import { configSchema, loadConfig } from '@keeco/config';
import { PgCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { SecretsBox } from '@keeco/secrets';
import { createPool } from '@keeco/storage';
import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { registerPluginOnlineConfiguration } from '../apps/api/src/plugin-online-configuration.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});
const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('online channel configuration on an isolated database schema', () => {
  it('seals credentials, preserves untouched secrets, serves new grants to the adapter and fences conflicting enterprises and versions', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = `plugin_config_${randomBytes(10).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    cleanup.push(async () => {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(await readFile('migrations/0201_credential_records.sql', 'utf8'));
    const credentials = new PgCredentialStore(
      pool,
      new SecretsBox({ masterKey: randomBytes(32).toString('base64') })
    );
    const owner = newEntityId();
    const other = newEntityId();
    const actorId = newEntityId();
    const app = Fastify();
    cleanup.push(() => app.close());
    registerPluginOnlineConfiguration(app, {
      config: configSchema.parse({}),
      credentials,
      writableCredentials: credentials,
      resolveActor: (request) => ({
        tenantId: request.headers['x-test-enterprise'] === 'other' ? other : owner,
        userId: actorId
      }),
      authorize: async () => true
    });
    const url = '/api/v1/plugin-configuration/online/feishu-channel';
    const save = (values: Record<string, unknown>, expectedControlVersion: number) =>
      app.inject({ method: 'POST', url, payload: { values, expectedControlVersion } });
    expect(
      (await save({ appId: 'cli_test', appSecret: 'super-secret', groupMentions: true }, 1))
        .statusCode
    ).toBe(400);
    const initial = await save(
      { appId: 'cli_test', appSecret: 'super-secret', verificationToken: 'callback-secret' },
      1
    );
    expect(initial.statusCode).toBe(200);
    expect(initial.body).not.toContain('super-secret');
    expect(initial.body).not.toContain('callback-secret');
    expect(initial.json().secretFieldsSet).toEqual(
      expect.arrayContaining(['appSecret', 'verificationToken'])
    );
    expect(initial.json().controlVersion).toBe(2);
    const reader = new GrantChannelCredentialsReader(credentials);
    expect((await reader.resolve('feishu'))?.appSecret).toBe('super-secret');
    expect((await save({ botOpenId: 'ou_test', groupMentions: true }, 2)).statusCode).toBe(200);
    expect(await reader.resolve('feishu')).toMatchObject({
      appSecret: 'super-secret',
      groupMentions: true,
      botOpenId: 'ou_test'
    });
    expect((await save({ appSecret: 'stale-secret' }, 2)).statusCode).toBe(409);
    const otherView = await app.inject({ url, headers: { 'x-test-enterprise': 'other' } });
    expect(otherView.statusCode).toBe(200);
    expect(otherView.json().configured).toBe(false);
    expect(otherView.body).not.toContain('cli_test');
    const stored = await pool.query('SELECT sealed_payload FROM credential_records');
    expect(JSON.stringify(stored.rows)).not.toContain('super-secret');
    expect(JSON.stringify(stored.rows)).not.toContain('callback-secret');
    await expect(
      credentials.modifyRecord(
        other,
        channelCredentialKey('feishu'),
        () => ({ appId: 'other' }),
        true
      )
    ).rejects.toThrow('another tenant');
    const telegram = '/api/v1/plugin-configuration/online/telegram-channel';
    const token = '123456:test-bot-secret';
    const telegramSave = await app.inject({
      method: 'POST',
      url: telegram,
      payload: {
        values: { appId: token, verificationToken: 'fixture-webhook-proof' },
        expectedControlVersion: 1
      }
    });
    expect(telegramSave.statusCode).toBe(200);
    expect(telegramSave.body).not.toContain(token);
    expect((await app.inject({ url: telegram })).body).not.toContain(token);
    expect((await reader.resolve('telegram'))?.appId).toBe(token);
    const wecom = '/api/v1/plugin-configuration/online/wecom-channel';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: wecom,
          payload: {
            values: { appId: 'corp-test', appSecret: 'secret', agentId: 1 },
            expectedControlVersion: 1
          }
        })
      ).statusCode
    ).toBe(400);
    const independent = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-test-enterprise': 'other' },
      payload: {
        values: { appId: 'other-app', appSecret: 'other-secret', verificationToken: 'other-proof' },
        expectedControlVersion: 1
      }
    });
    expect(independent.statusCode).toBe(200);
    expect(await reader.resolve('feishu', { tenantId: owner })).toMatchObject({
      appId: 'cli_test'
    });
    expect(await reader.resolve('feishu', { tenantId: other })).toMatchObject({
      appId: 'other-app'
    });
    await expect(reader.resolve('feishu')).rejects.toThrow();
    const claims = await Promise.allSettled(
      [owner, other].map((tenant) =>
        credentials.modifyRecord(
          tenant,
          channelCredentialKey('dingtalk'),
          () => ({ appId: 'test' }),
          true
        )
      )
    );
    expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(claims.filter((result) => result.status === 'rejected')).toHaveLength(1);
  });
});
