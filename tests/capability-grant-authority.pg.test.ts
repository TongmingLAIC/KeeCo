import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import {
  CapabilityPermissions,
  permissionDigest,
  SYSTEM_PERMISSION_KEY
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

async function world() {
  const config = await loadConfig(
    process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
  );
  if (!config.database) throw new Error('Independent test database required');
  const schema = `grant_authority_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 600_000,
    rememberMeTtlMs: 600_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
  });
  const close = async () => {
    accounts.close();
    await accounts.drain();
    await dropTestSchema(pool, schema);
    await pool.end();
  };
  try {
    await migrate(pool, resolve('migrations'), schema);
    const { login } = await accounts.register({
      email: 'grant@example.test',
      password: 'Isolated-Grant-2026!',
      ip: null,
      userAgent: null
    });
    const auth = login.principal.authentication;
    const catalog = [
      {
        id: 'computer.open',
        capability: 'computer.open',
        title: 'Computer access',
        domain: '电脑使用',
        registered: true,
        sideEffect: 'none' as const,
        schema: { type: 'object' }
      }
    ];
    const permissions = new CapabilityPermissions(pool, () => catalog);
    const personal = (await permissions.identity(auth)).contexts.find(
      (c) => c.kind === 'personal'
    )!;
    const tenant = newEntityId(),
      member = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,status,kind) VALUES($1,'Grant company','active','organization')",
      [tenant]
    );
    await pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'member@example.test','Member','active','[]','',now(),now())",
      [member, tenant]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [member, auth.accountId, tenant]
    );
    return { pool, schema, close, permissions, auth, catalog, personal, tenant, member };
  } catch (error) {
    await close();
    throw error;
  }
}

describe.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'resource switch authority in isolated PostgreSQL',
  () => {
    it('reads only the dedicated switch and retains archived grants for audit', async () => {
      const w = await world();
      try {
        const scope = {
          contextIds: [w.personal.id],
          definitionDigest: permissionDigest(w.catalog[0]!.schema)
        };
        await w.pool.query(
          "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,authorization_scope) VALUES ($1,$2,'computer.open',true,7,'allow',$3)",
          [w.auth.accountId, SYSTEM_PERMISSION_KEY, scope]
        );
        await w.pool.query(
          "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode) VALUES ($1,'builtin:assistant','computer.open',false,1,'deny')",
          [w.auth.accountId]
        );
        const historicalId = newEntityId();
        await w.pool.query(
          "INSERT INTO capability_authorizations(id,account_id,executor_key,capability,scope,scope_digest) VALUES ($1,$2,$3,'computer.open',$4,'archived')",
          [historicalId, w.auth.accountId, SYSTEM_PERMISSION_KEY, { kind: 'resources', ...scope }]
        );
        expect(await w.permissions.resourceAccessSetting(w.auth, 'computer.open')).toMatchObject({
          enabled: false,
          settingsRevision: 0
        });
        expect(await w.permissions.setResourceAccess(w.auth, 'computer.open', true, 0)).toEqual({
          enabled: true,
          revision: 1
        });
        expect(await w.permissions.resourceAccessSetting(w.auth, 'computer.open')).toMatchObject({
          enabled: true,
          authorizationScope: { contextIds: [w.personal.id] }
        });
        const active = await w.permissions.snapshot(w.auth, SYSTEM_PERMISSION_KEY);
        expect(active.grants).toEqual([]);
        expect((await w.permissions.list(w.auth)).map((entry) => entry.id)).toContain(historicalId);
        expect(
          (
            await w.pool.query(
              'SELECT revision,mode FROM account_capability_settings WHERE executor_key=$1',
              [SYSTEM_PERMISSION_KEY]
            )
          ).rows
        ).toEqual([{ revision: 7, mode: 'allow' }]);
      } finally {
        await w.close();
      }
    });

    it('rolls back the resource switch if its event fails, and serializes competing revisions', async () => {
      const w = await world();
      try {
        await w.pool
          .query(`CREATE FUNCTION fail_resource_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'resource event failure'; END $$;
          CREATE TRIGGER fail_resource_event BEFORE INSERT ON account_capability_setting_events FOR EACH ROW EXECUTE FUNCTION fail_resource_event();`);
        await expect(
          w.permissions.setResourceAccess(w.auth, 'computer.open', true, 0)
        ).rejects.toThrow('resource event failure');
        expect(
          (await w.pool.query('SELECT id FROM account_capability_setting_events')).rows
        ).toEqual([]);
        expect(
          (await w.pool.query('SELECT capability FROM account_capability_settings')).rows
        ).toEqual([]);
        await w.pool.query('DROP TRIGGER fail_resource_event ON account_capability_setting_events');
        const changes = await Promise.allSettled([
          w.permissions.setResourceAccess(w.auth, 'computer.open', true, 0),
          w.permissions.setResourceAccess(w.auth, 'computer.open', true, 0)
        ]);
        expect(changes.map((change) => change.status).sort()).toEqual(['fulfilled', 'rejected']);
        await expect(
          w.permissions.setResourceAccess(w.auth, 'computer.open', false, 0)
        ).rejects.toThrow('capability_setting_conflict');
        await expect(
          w.permissions.setResourceAccess(w.auth, 'computer.open', false, 1)
        ).resolves.toEqual({ enabled: false, revision: 2 });
        expect(
          (
            await w.pool.query(
              'SELECT mode,revision FROM account_capability_setting_events ORDER BY revision'
            )
          ).rows
        ).toEqual([
          { mode: 'allow', revision: 1 },
          { mode: 'deny', revision: 2 }
        ]);
      } finally {
        await w.close();
      }
    });
  }
);
