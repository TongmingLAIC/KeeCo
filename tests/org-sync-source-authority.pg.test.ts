import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { OrgSyncService } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  captureOrgSyncSource,
  orgSyncSourceAuthority
} from '../apps/api/src/org-sync-source-authority.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

// Original authority tables in an isolated PostgreSQL schema; no platform/model calls.
async function fixture(platform = false) {
  const config = await loadConfig(testDatabaseConfigPath);
  if (!config.database) throw Error('isolated PostgreSQL required');
  const schema = `org_authority_${randomBytes(6).toString('hex')}`;
  const settings = { ...boundedTestDatabase(config.database, schema), maxConnections: 1 };
  const pool = createPool(settings, () => {}),
    peer = createPool(settings, () => {});
  const close = async () => {
    await peer.end();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  };
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`
      CREATE TABLE identity_tenants(id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')));
      CREATE TABLE enterprise_auth_settings(tenant_id TEXT, provider TEXT, enabled BOOLEAN, corp_id TEXT, client_id TEXT, client_secret_sealed TEXT, updated_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(tenant_id,provider));
      CREATE TABLE platform_login_hosts(id TEXT PRIMARY KEY, hostname TEXT UNIQUE, feishu_enabled BOOLEAN, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE platform_oauth_settings(host_id TEXT, provider TEXT, enabled BOOLEAN, client_id TEXT, client_secret_sealed TEXT, updated_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(host_id,provider));
      CREATE TABLE domain_writes(value TEXT);
    `);
    const input = {
      tenantId: newEntityId(),
      actorId: newEntityId(),
      provider: 'feishu' as const,
      strategy: 'merge' as const,
      targetTeamId: '',
      idempotencyKey: 'isolated',
      loginHostname: 'login.example.test'
    };
    const hostId = newEntityId();
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const sealed = box.encrypt(
      'isolated-only',
      new TextEncoder().encode(platform ? 'platform-oauth-secret' : 'enterprise-auth-secret')
    );
    await pool.query(
      "INSERT INTO identity_tenants(id,kind,name) VALUES($1,'organization','Enterprise')",
      [input.tenantId]
    );
    await pool.query(
      "INSERT INTO enterprise_auth_settings(tenant_id,provider,enabled,corp_id,client_id,client_secret_sealed) VALUES($1,'feishu',true,'corp-bound',$2,$3)",
      [input.tenantId, platform ? '' : 'enterprise-app', platform ? null : sealed]
    );
    await pool.query(
      'INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES($1,$2,true)',
      [hostId, input.loginHostname]
    );
    await pool.query(
      "INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed) VALUES($1,'feishu',true,'host-app',$2)",
      [hostId, sealed]
    );
    return { pool, peer, close, input, sealed, hostId };
  } catch (error) {
    await close();
    throw error;
  }
}

it.each([false, true])(
  'captures the exact %s source without decrypting or including secrets in proof',
  async (platform) => {
    const f = await fixture(platform);
    try {
      const captured = await captureOrgSyncSource(f.pool, f.input);
      expect(captured.credentials).toEqual({
        clientId: platform ? 'host-app' : 'enterprise-app',
        clientSecretSealed: f.sealed,
        purpose: platform ? 'platform-oauth-secret' : 'enterprise-auth-secret'
      });
      const proof = captured.complete('corp-bound');
      expect(JSON.stringify(proof)).not.toContain(f.sealed);
      expect(JSON.stringify(proof)).not.toContain('isolated-only');
      expect(() => captured.complete('different-corp')).toThrow();
      const client = await f.pool.connect();
      try {
        await client.query('BEGIN');
        await orgSyncSourceAuthority.verify(client, { input: f.input, proof, stage: 'preview' });
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      await f.close();
    }
  }
);

it.each([
  'UPDATE enterprise_auth_settings SET enabled=false',
  "UPDATE enterprise_auth_settings SET corp_id='other'",
  "UPDATE enterprise_auth_settings SET client_secret_sealed='rotated'",
  "UPDATE enterprise_auth_settings SET client_id='other-app'",
  'UPDATE enterprise_auth_settings SET enabled=enabled',
  "UPDATE identity_tenants SET kind='personal'",
  "UPDATE identity_tenants SET status='suspended'",
  'DELETE FROM enterprise_auth_settings'
])('rejects captured enterprise evidence after %s', async (sql) => {
  const f = await fixture();
  try {
    const captured = await captureOrgSyncSource(f.pool, f.input);
    await f.pool.query(sql);
    // Completion cannot reread current configuration and bless the old response.
    const proof = captured.complete('corp-bound');
    await expect(
      orgSyncSourceAuthority.verify(f.pool, { input: f.input, proof, stage: 'apply' })
    ).rejects.toMatchObject({ code: 'org_source_changed' });
  } finally {
    await f.close();
  }
});

it.each([
  'UPDATE platform_login_hosts SET feishu_enabled=false',
  "UPDATE platform_login_hosts SET hostname='other.example.test'",
  'UPDATE platform_oauth_settings SET enabled=false',
  "UPDATE platform_oauth_settings SET client_secret_sealed='rotated'",
  "UPDATE enterprise_auth_settings SET client_id='new-enterprise',client_secret_sealed='new-secret'"
])('rejects captured Host fallback after %s', async (sql) => {
  const f = await fixture(true);
  try {
    const captured = await captureOrgSyncSource(f.pool, f.input);
    await f.pool.query(sql);
    await expect(
      orgSyncSourceAuthority.verify(f.pool, {
        input: f.input,
        proof: captured.complete('corp-bound'),
        stage: 'apply'
      })
    ).rejects.toMatchObject({ code: 'org_source_changed' });
  } finally {
    await f.close();
  }
});

it('rejects partial enterprise credentials instead of borrowing Host credentials', async () => {
  const f = await fixture(true);
  try {
    await f.pool.query("UPDATE enterprise_auth_settings SET client_id='partial'");
    await expect(captureOrgSyncSource(f.pool, f.input)).rejects.toMatchObject({
      code: 'org_provider_unavailable'
    });
  } finally {
    await f.close();
  }
});

it('refuses an enterprise suspended before capture, even with complete credentials', async () => {
  const f = await fixture();
  try {
    await f.pool.query("UPDATE identity_tenants SET status='suspended'");
    await expect(captureOrgSyncSource(f.pool, f.input)).rejects.toMatchObject({
      code: 'org_provider_unavailable'
    });
  } finally {
    await f.close();
  }
});

it('holds original source locks until the caller commits, using the only supplied connection', async () => {
  const f = await fixture(true);
  const client = await f.pool.connect();
  const blocked = await f.peer.connect();
  try {
    const captured = await captureOrgSyncSource(client, f.input);
    await client.query('BEGIN');
    await orgSyncSourceAuthority.verify(client, {
      input: f.input,
      proof: captured.complete('corp-bound'),
      stage: 'apply'
    });
    await blocked.query("SET lock_timeout='100ms'");
    for (const sql of [
      'UPDATE platform_oauth_settings SET enabled=false',
      'UPDATE platform_login_hosts SET feishu_enabled=false',
      'UPDATE enterprise_auth_settings SET enabled=false',
      "UPDATE identity_tenants SET kind='personal'"
    ])
      await expect(blocked.query(sql)).rejects.toMatchObject({ code: '55P03' });
    await client.query("INSERT INTO domain_writes VALUES('committed')");
    await client.query('COMMIT');
    await blocked.query('UPDATE platform_oauth_settings SET enabled=false');
    await expect(
      orgSyncSourceAuthority.verify(client, {
        input: f.input,
        proof: captured.complete('corp-bound'),
        stage: 'apply'
      })
    ).rejects.toMatchObject({ code: 'org_source_changed' });
    expect((await client.query('SELECT * FROM domain_writes')).rows).toEqual([
      { value: 'committed' }
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    blocked.release();
    await f.close();
  }
});

it.each(['org_import_runs', 'org_sync_operations'] as const)(
  'rolls back original domain data and receipts when %s revokes the source, then retries',
  async (table) => {
    const f = await fixture(true);
    try {
      await f.pool.query(`
        CREATE TABLE teams(id UUID PRIMARY KEY,tenant_id UUID,name TEXT,parent_team_id UUID,created_by UUID,deleted BOOLEAN DEFAULT FALSE,updated_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE identity_users(id UUID PRIMARY KEY,tenant_id UUID,email TEXT);
        CREATE TABLE org_sync_snapshots(tenant_id UUID,digest TEXT,provider TEXT,snapshot JSONB,created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(tenant_id,digest));
        CREATE TABLE org_sync_sources(tenant_id UUID,provider TEXT,external_org_id TEXT,PRIMARY KEY(tenant_id,provider));
        CREATE TABLE org_sync_teams(tenant_id UUID,provider TEXT,external_id TEXT,team_id UUID,PRIMARY KEY(tenant_id,provider,external_id));
        CREATE TABLE org_sync_users(tenant_id UUID,provider TEXT,external_id TEXT,user_id UUID);
        CREATE TABLE org_sync_memberships(tenant_id UUID,provider TEXT,team_id UUID,user_id UUID);
        CREATE TABLE team_members(team_id UUID,user_id UUID,added_by UUID);
        CREATE TABLE org_sync_operations(tenant_id UUID,idempotency_key TEXT,request_digest TEXT,result JSONB,PRIMARY KEY(tenant_id,idempotency_key));
        CREATE TABLE org_import_runs(id UUID PRIMARY KEY,tenant_id UUID,mode TEXT,source TEXT,status TEXT,summary JSONB,created_by UUID);
      `);
      const capture = await captureOrgSyncSource(f.pool, f.input);
      const service = new OrgSyncService(
        f.pool,
        async () => ({
          externalOrgId: capture.externalOrgId,
          departments: [{ id: 'external-dept', name: 'Imported department', parentId: null }],
          users: [],
          sourceProof: capture.complete('corp-bound')
        }),
        orgSyncSourceAuthority
      );
      const preview = await service.preview(f.input);
      await f.pool.query(`
        CREATE FUNCTION revoke_org_source() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN UPDATE platform_oauth_settings SET enabled=false; RETURN NEW; END $$;
        CREATE TRIGGER revoke_source AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION revoke_org_source();
      `);
      const input = { ...f.input, snapshotDigest: preview.snapshotDigest };
      await expect(service.apply(input)).rejects.toMatchObject({ code: 'org_source_changed' });
      for (const domain of ['teams', 'org_sync_operations', 'org_import_runs'])
        expect((await f.pool.query(`SELECT * FROM ${domain}`)).rows).toEqual([]);
      expect(
        (await f.pool.query('SELECT enabled FROM platform_oauth_settings')).rows[0].enabled
      ).toBe(true);
      await f.pool.query(`DROP TRIGGER revoke_source ON ${table}`);
      const result = await service.apply(input);
      expect(result).toMatchObject({ summary: { departmentsCreated: 1 } });
      await f.pool.query('UPDATE platform_oauth_settings SET enabled=false');
      expect(await service.apply(input)).toEqual({ ...result, reused: true });
      await expect(service.apply({ ...input, idempotencyKey: 'new-call' })).rejects.toMatchObject({
        code: 'org_source_changed'
      });
    } finally {
      await f.close();
    }
  }
);

it.each([
  'authority',
  'tenantId',
  'provider',
  'loginHostname',
  'reference',
  'bindingDigest',
  'externalOrgId'
] as const)('does not accept a forged %s proof field', async (field) => {
  const f = await fixture();
  try {
    const source = await captureOrgSyncSource(f.pool, f.input);
    const proof = { ...source.complete('corp-bound'), [field]: 'forged' };
    await expect(
      orgSyncSourceAuthority.verify(f.pool, { input: f.input, proof, stage: 'apply' })
    ).rejects.toMatchObject({ code: 'org_source_changed' });
  } finally {
    await f.close();
  }
});

it('keeps the captured scope and five-minute observation fixed when caller inputs change', async () => {
  const f = await fixture();
  try {
    const input = { ...f.input };
    const source = await captureOrgSyncSource(f.pool, input);
    const first = source.complete('corp-bound');
    input.tenantId = newEntityId();
    input.loginHostname = 'other.example.test';
    expect(source.complete('corp-bound')).toEqual(first);
    expect(Date.parse(first.expiresAt) - Date.parse(first.observedAt)).toBe(300_000);
    expect(Object.isFrozen(source.credentials)).toBe(true);
    expect(Object.isFrozen(first)).toBe(true);
    await orgSyncSourceAuthority.verify(f.pool, { input: f.input, proof: first, stage: 'apply' });
  } finally {
    await f.close();
  }
});

it.each([
  'login.example.test/path',
  'other@login.example.test',
  'login.example.test#fragment',
  'unknown.example.test'
])('refuses an ambiguous or unknown Host source: %s', async (loginHostname) => {
  const f = await fixture(true);
  try {
    await expect(captureOrgSyncSource(f.pool, { ...f.input, loginHostname })).rejects.toMatchObject(
      { code: 'org_provider_unavailable' }
    );
  } finally {
    await f.close();
  }
});

it.each([false, true])('keeps DingTalk credentials enterprise-only (absent=%s)', async (absent) => {
  const f = await fixture(absent);
  try {
    await f.pool.query("UPDATE enterprise_auth_settings SET provider='dingtalk'");
    const input = { ...f.input, provider: 'dingtalk' as const };
    if (absent) {
      await expect(captureOrgSyncSource(f.pool, input)).rejects.toMatchObject({
        code: 'org_provider_unavailable'
      });
    } else {
      const source = await captureOrgSyncSource(f.pool, input);
      expect(source.credentials.clientId).toBe('enterprise-app');
      await orgSyncSourceAuthority.verify(f.pool, {
        input,
        proof: source.complete('corp-bound'),
        stage: 'apply'
      });
    }
  } finally {
    await f.close();
  }
});
