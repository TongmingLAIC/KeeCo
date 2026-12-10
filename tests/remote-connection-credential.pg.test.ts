import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { DeviceTrustStore } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('persists the attested link through PostgreSQL rotation and clears it on unrelated reenrollment', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `remote_link_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const outboundSealer = {
      activeKeyId: async () => 'isolated',
      seal: async (text: string, aad?: Uint8Array) => box.encrypt(text, Buffer.from(aad ?? [])),
      unseal: async (text: string, aad?: Uint8Array) => box.decrypt(text, Buffer.from(aad ?? []))
    };
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      outboundSealer
    });
    const accountLink = {
      linkId: newEntityId(),
      accountId: newEntityId(),
      deviceId: newEntityId()
    };
    const record = {
      targetScope: `cloud:${newEntityId()}`,
      deviceKey: 'isolated-key',
      generation: 1,
      baseUrl: 'https://example.test',
      targetTenantId: newEntityId()
    };
    const expected = await store.recordOutboundCredential({ ...record, accountLink });
    expect(expected).toMatchObject({ accountLink });
    expect(
      await store.rotateOutboundCredential({
        expected,
        targetScope: record.targetScope,
        deviceKey: 'isolated-rotated',
        generation: 2
      })
    ).toMatchObject({ accountLink });
    const reopened = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      outboundSealer
    });
    expect(await reopened.outboundCredentialOf(record.targetScope)).toMatchObject({
      kind: 'ok',
      accountLink
    });
    await reopened.recordOutboundCredential({ ...record, deviceKey: 'different-device' });
    expect(await reopened.outboundCredentialOf(record.targetScope)).not.toHaveProperty(
      'accountLink'
    );
    await expect(
      reopened.rotateOutboundCredential({
        expected,
        targetScope: record.targetScope,
        deviceKey: 'late-old-key',
        generation: 2
      })
    ).rejects.toMatchObject({ code: 'OUTBOUND_CREDENTIAL_CHANGED' });
    expect(await reopened.outboundCredentialOf(record.targetScope)).toMatchObject({
      deviceKey: 'different-device',
      generation: 1
    });
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60000);
