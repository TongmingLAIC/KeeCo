import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { ConnectionsService, createInMemoryTestConnector } from '@keeco/connections';

const endpoint = (connection: string) => {
  const url = new URL(connection);
  return `${['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'loopback' : url.hostname}:${url.port || 5432}${url.pathname}`;
};
const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('connections over the encrypted credential store (isolated PostgreSQL)', () => {
  it('preserves references across restart, coalesces refresh across service instances and refuses revoked credentials', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Independent test database required');
    for (const dailyPath of ['config/local.yaml', '.local/dev.yaml']) {
      if (!existsSync(dailyPath)) continue;
      const daily = await loadConfig(dailyPath);
      if (
        daily.database &&
        endpoint(config.database.connectionString) === endpoint(daily.database.connectionString)
      )
        throw Error('Test database must differ from daily database');
    }
    const schema = `connections_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const tenantId = newEntityId(),
      userId = newEntityId(),
      accountId = newEntityId();
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const handle = createInMemoryTestConnector();
    const store = new SqlCredentialStore(postgresIsolatedEngine(pool), box);
    const options = { store, adapters: [handle.adapter], resolveAccountId: async () => accountId };
    const first = new ConnectionsService(options);
    const restarted = new ConnectionsService(options);
    let created = false;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      await pool.query(await readFile('migrations/0201_credential_records.sql', 'utf8'));
      const account = await first.connect({
        tenantId,
        userId,
        connectorId: 'test-service',
        visibility: 'personal',
        account: {}
      });
      const binding = {
        connectorId: 'test-service',
        connectionId: account.connectionId,
        operations: ['echo']
      };
      const rows = await pool.query('SELECT sealed_payload FROM credential_records');
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].sealed_payload).not.toContain('test-token');
      expect(rows.rows[0].sealed_payload).not.toContain(userId);
      expect((await restarted.list(tenantId, userId))[0]).toMatchObject({
        connectionId: account.connectionId,
        ownerAccountId: accountId
      });
      handle.controller.rotateTokens();
      await Promise.all(
        [first, restarted].map((service) =>
          service.invoke(tenantId, userId, binding, 'echo', { message: 'hello' })
        )
      );
      expect(handle.controller.refreshCount()).toBe(1);
      const calls = handle.controller.invokeCount();
      await first.disconnect(tenantId, userId, account.connectionId);
      await expect(restarted.invoke(tenantId, userId, binding, 'echo', {})).rejects.toMatchObject({
        code: 'connector_revoked'
      });
      expect(handle.controller.invokeCount()).toBe(calls);
      // Ciphertext cannot be transplanted to a different record address.
      const otherId = newEntityId();
      await pool.query(
        'INSERT INTO credential_records(tenant_id,scope,record_id,sealed_payload) VALUES($1,$2,$3,$4)',
        [tenantId, 'connection', otherId, rows.rows[0].sealed_payload]
      );
      await expect(
        store.readRecord(tenantId, credentialKey('connection', otherId))
      ).rejects.toMatchObject({ code: 'credential_unreadable' });
    } finally {
      first.close();
      restarted.close();
      try {
        if (created) await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  });
});
