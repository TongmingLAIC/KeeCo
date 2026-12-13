import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ExternalAppChannelCredentials,
  externalAppChannelCredentialKey,
  type ExternalAppChannelBinding,
  type ExternalAppChannelAuthorize,
  type ExternalAppChannelProvisionGuard
} from '../apps/api/src/external-app-channel-credentials.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const path = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(path) ? it : it.skip;
const identity = (binding: ExternalAppChannelBinding) =>
  JSON.stringify([
    binding.owner.kind,
    binding.owner.id,
    binding.tenantId,
    binding.installationId,
    binding.provider,
    binding.providerAppId,
    binding.externalAccountId,
    binding.appId
  ]);
const configuration = (appId: string, botOpenId = 'original-bot') => ({
  appId,
  botOpenId,
  verificationToken: 'isolated-verification',
  encryptKey: 'isolated-encryption',
  groupMentions: false,
  timestampWindowSec: 300,
  agentId: 0
});

test('uses one real PG connection for bound channel credentials and rolls back late-revoked provisioning', async () => {
  const config = await loadConfig(path);
  if (!config.database) throw new Error('isolated database required');
  const schema = `external_channel_${randomBytes(6).toString('hex')}`;
  const pool = createPool(
    { ...boundedTestDatabase(config.database, schema), maxConnections: 1 },
    () => {}
  );
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE credential_records (
      tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
      sealed_payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY(tenant_id,scope,record_id))`);
    await pool.query(`CREATE TABLE channel_test_authority (
      installation_id TEXT PRIMARY KEY, binding TEXT NOT NULL,
      generation INTEGER NOT NULL, app_partition TEXT NOT NULL, active BOOLEAN NOT NULL)`);
    await pool.query('CREATE TABLE channel_test_provision_checks (installation_id TEXT NOT NULL)');
    const credentials = new SqlCredentialStore(
      postgresIsolatedEngine(pool),
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const tenantId = newEntityId(),
      appPartition = newEntityId();
    const makeBinding = (appId: string): ExternalAppChannelBinding => ({
      owner: { kind: 'account', id: newEntityId() },
      tenantId,
      installationId: newEntityId(),
      provider: 'feishu',
      providerAppId: newEntityId(),
      externalAccountId: newEntityId(),
      appId
    });
    const one = makeBinding('cli_pg_one'),
      two = makeBinding('cli_pg_two');
    for (const binding of [one, two]) {
      await pool.query('INSERT INTO channel_test_authority VALUES ($1,$2,1,$3,TRUE)', [
        binding.installationId,
        identity(binding),
        appPartition
      ]);
      await credentials.transactRecord(
        appPartition,
        credentialKey('provider-app', binding.providerAppId),
        () => ({ clientSecret: `secret-${binding.appId}` })
      );
    }
    let hostActive = true,
      revokeAfterInnerTask = false,
      transactionChecks = 0;
    const authorize: ExternalAppChannelAuthorize = async (binding, action, reader) => {
      if (action === 'provision') {
        // A second pool acquisition here would deadlock maxConnections=1.
        if (!reader) throw new Error('transaction reader required');
        transactionChecks++;
      }
      const row = (
        await (reader ?? pool).query(
          'SELECT * FROM channel_test_authority WHERE installation_id=$1' +
            (reader ? ' FOR SHARE' : ''),
          [binding.installationId]
        )
      ).rows[0];
      if (!hostActive || !row || !row['active'] || row['binding'] !== identity(binding))
        throw new Error('isolated authority revoked');
      return {
        generation: String(row['generation']),
        appCredentialTenantId: String(row['app_partition'])
      };
    };
    const guard: ExternalAppChannelProvisionGuard = async (binding, reader, task) => {
      // PG row locks must be acquired through the transaction reader, not by the outer callback.
      if (!reader) return task();
      const before = await authorize(binding, 'provision', reader);
      await reader.query('INSERT INTO channel_test_provision_checks VALUES ($1)', [
        binding.installationId
      ]);
      const result = await task();
      // Deterministic host-lifecycle revocation after construction of the new
      // payload. The database transaction and its rollback are real PostgreSQL.
      if (revokeAfterInnerTask) hostActive = false;
      const after = await authorize(binding, 'provision', reader);
      if (
        before.generation !== after.generation ||
        before.appCredentialTenantId !== after.appCredentialTenantId
      )
        throw new Error('isolated authority changed');
      return result;
    };
    const bound = (binding: ExternalAppChannelBinding) =>
      new ExternalAppChannelCredentials({
        binding,
        credentials,
        authorize,
        withProvisionAuthority: guard
      });
    const first = bound(one),
      second = bound(two);
    expect(await first.provision(configuration(one.appId), null)).toBe(1);
    expect(await second.provision(configuration(two.appId, 'second-bot'), null)).toBe(1);
    expect(transactionChecks).toBeGreaterThanOrEqual(8);
    expect(pool.totalCount).toBe(1);
    expect((await first.resolve('feishu'))?.appSecret).toBe('secret-cli_pg_one');
    expect((await second.resolve('feishu'))?.appSecret).toBe('secret-cli_pg_two');
    const key = externalAppChannelCredentialKey(one.installationId);
    const original = await credentials.readRecord(one.tenantId, key);
    expect(JSON.stringify(original)).not.toContain('secret-cli');
    expect(
      await credentials.readRecord(one.tenantId, credentialKey('feishu', 'default'))
    ).toBeUndefined();
    const sealedBefore = (
      await pool.query(
        "SELECT sealed_payload FROM credential_records WHERE tenant_id=$1 AND scope='channel-feishu' AND record_id=$2",
        [one.tenantId, one.installationId]
      )
    ).rows[0]!.sealed_payload;
    const checksBefore = (await pool.query('SELECT * FROM channel_test_provision_checks')).rows;
    revokeAfterInnerTask = true;
    await expect(
      first.provision(configuration(one.appId, 'must-roll-back'), 1)
    ).rejects.toMatchObject({ code: 'channel_event_credentials' });
    expect(await credentials.readRecord(one.tenantId, key)).toEqual(original);
    expect((await pool.query('SELECT * FROM channel_test_provision_checks')).rows).toEqual(
      checksBefore
    );
    expect(
      (
        await pool.query(
          "SELECT sealed_payload FROM credential_records WHERE tenant_id=$1 AND scope='channel-feishu' AND record_id=$2",
          [one.tenantId, one.installationId]
        )
      ).rows[0]!.sealed_payload
    ).toBe(sealedBefore);
    await expect(first.resolve('feishu')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
    hostActive = true;
    revokeAfterInnerTask = false;
    expect((await first.resolve('feishu'))?.botOpenId).toBe('original-bot');
    expect(await first.provision(configuration(one.appId, 'authorized-update'), 1)).toBe(2);
    expect((await first.resolve('feishu'))?.botOpenId).toBe('authorized-update');
    for (const replacement of [
      { owner: two.owner },
      { tenantId: newEntityId() },
      { providerAppId: two.providerAppId },
      { externalAccountId: two.externalAccountId },
      { appId: two.appId }
    ]) {
      await expect(bound({ ...one, ...replacement }).resolve('feishu')).rejects.toMatchObject({
        code: 'channel_event_credentials'
      });
    }
    // Re-encrypted at a valid address still cannot relabel an installation.
    const secondRecord = await credentials.readRecord(
      two.tenantId,
      externalAppChannelCredentialKey(two.installationId)
    );
    await credentials.transactRecord(one.tenantId, key, () => secondRecord);
    await expect(first.resolve('feishu')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
    expect((await second.resolve('feishu'))?.botOpenId).toBe('second-bot');
    const rows = await pool.query('SELECT sealed_payload FROM credential_records');
    expect(JSON.stringify(rows.rows)).not.toMatch(
      /secret-cli|isolated-verification|isolated-encryption/
    );
    expect(pool.totalCount).toBe(1);
  } finally {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  }
}, 20_000);
