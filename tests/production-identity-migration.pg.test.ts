import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { isEntityId } from '@keeco/ids';
import { migrateProductionIdentity } from '../packages/identity/src/production-migration.js';
import { importLegacyGatewayKeys } from '../packages/model-gateway/src/access/legacy-import.js';
import { GatewayKeyService, SqlGatewayApiKeyStore } from '@keeco/model-gateway';
import { hashPassword } from '@keeco/identity';

const run = existsSync('.local/test-database.yaml') ? describe : describe.skip;
run('production identity migration in isolated schemas', () => {
  it('preserves tenant identities, tombstones and hierarchy without restoring revoked memberships on rerun', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Test database required');
    const suffix = randomBytes(8).toString('hex');
    const schema = `prod_identity_${suffix}`;
    const source = `prod_source_${suffix}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      // Historical importer is frozen on the unified-account schema (P5 gate).
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0251' });
      await pool.query(`CREATE SCHEMA ${source};
        CREATE TABLE ${source}.tenants(id text,name text,status text,deleted boolean,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
        CREATE TABLE ${source}.users(id text,tenant_id text,email text,display_name text,status text,deleted boolean,password_hash text,password_reset_required boolean DEFAULT false,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
        CREATE TABLE ${source}.teams(LIKE ${source}.tenants INCLUDING DEFAULTS,tenant_id text,parent_team_id text);
        CREATE TABLE ${source}.team_members(team_id text,user_id text,role text,created_at timestamptz DEFAULT now(),is_primary boolean);
        CREATE TABLE ${source}.roles(id text,code text);
        CREATE TABLE ${source}.user_roles(user_id text,role_id text);
        CREATE TABLE ${source}.user_external_identities(id text,user_id text,provider text,open_id text,union_id text,email_snapshot text,display_name_snapshot text,external_org_id text,bound_at timestamptz DEFAULT now());
        INSERT INTO ${source}.tenants(id,name,status,deleted) VALUES ('t1','One','active',false),('t2','Two','active',false);
        INSERT INTO ${source}.users(id,tenant_id,email,display_name,status,deleted,password_hash) VALUES
          ('u1','t1','same@example.test','One','active',false,repeat('a',64)),
          ('u2','t2','SAME@example.test','Two','active',false,repeat('b',64)),
          ('u3','t1','gone@example.test','Gone','active',true,repeat('c',64)),
          ('u4','t1','external@example.test','External','active',false,NULL);
        INSERT INTO ${source}.teams(id,name,status,deleted,tenant_id,parent_team_id) VALUES
          ('parent','Root','active',false,'t1',NULL),('child','Child','active',false,'t1','parent');
        INSERT INTO ${source}.team_members(team_id,user_id,role,is_primary) VALUES ('child','u1','member',true);
        INSERT INTO ${source}.roles VALUES ('r1','tenant_admin');
        INSERT INTO ${source}.user_roles VALUES ('u1','r1');`);
      const passwordPepper = randomBytes(32).toString('base64url');
      await pool.query(`UPDATE ${source}.users SET password_hash=$1 WHERE id='u1'`, [
        createHash('sha256').update(`${passwordPepper}:Original-user-one-123`).digest('hex')
      ]);
      await pool.query(`UPDATE ${source}.users SET password_hash=$1 WHERE id='u2'`, [
        await hashPassword('Original-user-two-123')
      ]);
      const options = { sourceSchema: source };
      expect(await migrateProductionIdentity(pool, options)).toMatchObject({
        tenants: 2,
        users: 4,
        teams: 2,
        memberships: 1
      });
      expect((await pool.query('SELECT count(*)::int AS n FROM identity_users')).rows[0].n).toBe(0);
      const imported = await migrateProductionIdentity(pool, { ...options, apply: true });
      expect(imported).toMatchObject({
        tenants: 2,
        users: 4,
        archivedUsers: 1,
        passwordsPreserved: 3,
        externalOnlyUsers: 1,
        memberships: 1
      });
      const users = (await pool.query('SELECT * FROM identity_users ORDER BY display_name')).rows;
      expect(users.every((row) => isEntityId(row.id) && isEntityId(row.tenant_id))).toBe(true);
      expect(users.find((row) => row.display_name === 'Gone').status).toBe('archived');
      expect(users.find((row) => row.display_name === 'External').password_change_required).toBe(
        false
      );
      expect(
        (
          await pool.query(
            'SELECT count(DISTINCT account_id)::int AS n FROM identity_account_memberships'
          )
        ).rows[0].n
      ).toBe(4);
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM teams WHERE parent_team_id IS NOT NULL'))
          .rows[0].n
      ).toBe(1);
      expect((await pool.query('SELECT is_primary FROM team_members')).rows[0].is_primary).toBe(
        true
      );
      const accounts = new AccountIdentityService(pool, {
        sessionTtlMs: 3_600_000,
        rememberMeTtlMs: 86_400_000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
      });
      // Duplicate historical emails and weak member hashes require explicit
      // ownership recovery; they must not select or synthesize an account.
      for (const [email, password] of [
        ['same@example.test', 'Original-user-one-123'],
        ['same@example.test', 'Original-user-two-123'],
        ['gone@example.test', 'Original-user-one-123']
      ] as const)
        expect(await accounts.login({ email, password, ip: null, userAgent: null })).toBeNull();
      accounts.close();

      await pool.query(`CREATE TABLE ${source}.gateway_api_keys (LIKE gateway_api_keys INCLUDING DEFAULTS,
        endpoint_scope text[],model_scope text[],workspace_scope text[],ip_allowlist text[]);
        ALTER TABLE ${source}.gateway_api_keys ALTER COLUMN scopes DROP NOT NULL;`);
      const pepper = randomBytes(32);
      const tokens = [randomBytes(24), randomBytes(24)].map(
        (secret) => `keeco-sk-${secret.toString('hex')}`
      );
      for (const [i, token] of tokens.entries()) {
        const digest =
          i === 0
            ? createHash('sha256').update(token).digest('hex')
            : `v2:${createHmac('sha256', pepper).update(token).digest('base64').replace(/=+$/, '')}`;
        await pool.query(
          `INSERT INTO ${source}.gateway_api_keys(id,tenant_id,user_id,name,token_preview,token_hash,scopes,purpose,app_kind)
          VALUES ($1,'t1','u1','Imported','redacted',$2,$3,$4,$5)`,
          [
            `key-${i}`,
            digest,
            i === 0 ? null : '[]',
            i === 0 ? 'general' : 'coding_agent',
            i === 0 ? 'api_key' : 'coding_agent'
          ]
        );
      }
      expect(
        await importLegacyGatewayKeys(pool, { sourceSchema: source, legacyPepper: pepper })
      ).toMatchObject({ imported: 2 });
      expect((await pool.query('SELECT count(*)::int AS n FROM gateway_api_keys')).rows[0].n).toBe(
        0
      );
      expect(
        await importLegacyGatewayKeys(pool, {
          sourceSchema: source,
          legacyPepper: pepper,
          apply: true
        })
      ).toMatchObject({ application: 1, coding: 1 });
      await pool.query(await readFile('migrations/1123_gateway_key_secrets.sql', 'utf8'));
      const keyService = new GatewayKeyService(
        new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true })),
        {
          legacyPepper: pepper
        }
      );
      for (const token of tokens) {
        const first = await keyService.verify(token);
        expect(isEntityId(first.id)).toBe(true);
        expect(first.scopes).toEqual({});
        expect((await keyService.verify(token)).id).toBe(first.id);
      }
      await pool.query("UPDATE gateway_api_keys SET status='revoked'");
      expect(
        await importLegacyGatewayKeys(pool, {
          sourceSchema: source,
          legacyPepper: pepper,
          apply: true
        })
      ).toMatchObject({ imported: 0, alreadyMapped: 2 });
      for (const token of tokens)
        await expect(keyService.verify(token)).rejects.toMatchObject({
          code: 'gateway_key_revoked'
        });
      await pool.query('DELETE FROM team_members');
      await pool.query(
        "UPDATE identity_users SET password_hash='user-changed-password-record' WHERE display_name='One'"
      );
      const repeat = await migrateProductionIdentity(pool, { ...options, apply: true });
      expect(repeat).toMatchObject({ tenants: 0, users: 0, teams: 0, memberships: 0 });
      expect((await pool.query('SELECT count(*)::int AS n FROM team_members')).rows[0].n).toBe(0);
      expect(
        (await pool.query("SELECT password_hash FROM identity_users WHERE display_name='One'"))
          .rows[0].password_hash
      ).toBe('user-changed-password-record');
      await pool.query(`UPDATE ${source}.teams SET parent_team_id='child' WHERE id='parent'`);
      await expect(migrateProductionIdentity(pool, { ...options, apply: true })).rejects.toThrow(
        'Invalid team hierarchy'
      );
      expect((await pool.query('SELECT count(*)::int AS n FROM identity_users')).rows[0].n).toBe(4);
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema},${source} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }, 60_000);
});
