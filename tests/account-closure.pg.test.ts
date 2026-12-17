import { consoleFixture } from './helpers/console-plugins.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, pgTransaction, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { managementCookie } from './helpers/account-world.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { hashPassword, hashSessionToken, newSessionToken, SqlIdentityStore } from '@keeco/identity';
import { InMemoryBlobStore } from '@keeco/artifacts';
import { createWorkingCheckpoint, SqlWorkingCheckpointStore } from '@keeco/agent-runtime';
import { workingCheckpointFixture } from './fixtures/working-checkpoint.js';
import { PersonalSpaceCleanup } from '../apps/api/src/personal-space-cleanup.js';
import { buildApp } from '../apps/api/src/app.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
interface WorldOptions {
  attachmentsAvailable?: boolean;
  lockTimeoutMs?: number;
}
async function fixture() {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `account_closure_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const directory = await mkdtemp(join(tmpdir(), 'keeco-closure-'));
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const cookieName = `keeco_${schema}`;
  const start = async ({ attachmentsAvailable = true, lockTimeoutMs }: WorldOptions = {}) => {
    const connection = new URL(database.connectionString);
    if (lockTimeoutMs)
      connection.searchParams.set(
        'options',
        connection.searchParams.get('options') + ' -c lock_timeout=' + lockTimeoutMs
      );
    const { app } = await buildApp(
      configSchema.parse({
        consolePlugins: (await consoleFixture(directory)).config,
        database: { ...database, connectionString: connection.toString() },
        artifacts: attachmentsAvailable ? { directory } : null,
        identity: { cookieName },
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      })
    );
    cleanup.push(() => app.close());
    return app;
  };
  return { pool, directory, schema, cookieName, start };
}

async function world(options: WorldOptions = {}) {
  const { pool, schema, cookieName, start } = await fixture();
  await migrateTestSchema(pool, schema);
  const app = await start(options);
  const cookieOf = (response: { headers: Record<string, unknown> }) => {
    const header = response.headers['set-cookie'];
    const cookies = (Array.isArray(header) ? header : [header]).filter(
      (value): value is string => typeof value === 'string' && value.startsWith(cookieName + '=')
    );
    expect(cookies).toHaveLength(1);
    return cookies[0]!.split(';')[0]!;
  };
  const login = (password = 'personal-password-123') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'person@example.test', password }
    });
  const register = async (email = 'person@example.test') => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'personal-password-123' }
    });
    expect(response.statusCode, response.body).toBe(201);
    return cookieOf(response);
  };
  return {
    pool,
    app,
    register,
    login,
    cookieOf,
    cookieName,
    schema,
    store: new SqlIdentityStore(postgresEngine(pool, { detached: true }))
  };
}

const confirmation = { currentPassword: 'personal-password-123', confirmation: 'close-account' };
type World = Awaited<ReturnType<typeof world>>;
async function profile(app: World['app'], cookie: string) {
  return (await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })).json();
}
async function close(app: World['app'], cookie: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/account/close',
    headers: { cookie },
    payload: confirmation
  });
}
async function teamWithTwoOwners(app: World['app'], alice: string, bob: string) {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/team-spaces',
    headers: { cookie: alice },
    payload: { name: 'Shared' }
  });
  expect(created.statusCode, created.body).toBe(201);
  const team = created.json();
  const invite = await app.inject({
    method: 'POST',
    url: `/api/v1/team-spaces/${team.id}/invitations`,
    headers: { cookie: alice },
    payload: {}
  });
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v1/team-spaces/invitations/accept',
    headers: { cookie: bob },
    payload: { token: invite.json().token }
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  const promoted = await app.inject({
    method: 'POST',
    url: `/api/v1/team-spaces/${team.id}/members/${accepted.json().contextId}/role`,
    headers: { cookie: alice },
    payload: { role: 'owner' }
  });
  expect(promoted.statusCode, promoted.body).toBe(200);
  return { ...team, bobContext: accepted.json().contextId };
}

describePg('whole account closure', { timeout: 60_000 }, () => {
  it('upgrades existing credentials unchanged and only backfills deletion ownership with unambiguous identity evidence', async () => {
    const { pool, directory, schema, start, cookieName } = await fixture();
    const history = join(directory, 'migrations');
    await mkdir(history);
    for (const name of await readdir('migrations'))
      if (/^\d{4}_.*\.sql$/.test(name) && name.slice(0, 4) <= '0086')
        await cp(resolve('migrations', name), join(history, name));
    await migrate(pool, history, schema);
    const seedAccount = async (email: string) => {
      const accountId = newEntityId(),
        tenantId = newEntityId(),
        userId = newEntityId();
      const passwordHash = await hashPassword('personal-password-123');
      const token = `acs_${newSessionToken()}`;
      await pgTransaction(pool, async (client) => {
        await client.query("INSERT INTO identity_tenants(id,kind) VALUES ($1,'personal')", [
          tenantId
        ]);
        await client.query(
          "INSERT INTO identity_accounts(id,authentication_mode) VALUES ($1,'account')",
          [accountId]
        );
        await client.query(
          'INSERT INTO identity_account_memberships(account_id,user_id,tenant_id) VALUES ($1,$2,$3)',
          [accountId, userId, tenantId]
        );
        await client.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
          VALUES($1,$2,$3,'Person','active','["tenant_admin"]',$4,now(),now())`,
          [userId, tenantId, email, passwordHash]
        );
        await client.query(
          "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES ($1,$2,'Person',$3)",
          [accountId, email, passwordHash]
        );
        await client.query(
          "INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at) VALUES ($1,$2,1,$3,now()+interval '1 day')",
          [newEntityId(), accountId, hashSessionToken(token)]
        );
      });
      return { accountId, token };
    };
    const alice = await seedAccount('person@example.test');
    const bob = await seedAccount('bob@example.test');
    const aliceCookie = `${cookieName}=${alice.token}`;
    const credentials = (
      await pool.query('SELECT * FROM identity_account_credentials ORDER BY account_id')
    ).rows;
    const sessions = (await pool.query('SELECT * FROM identity_account_sessions ORDER BY id')).rows;
    await pool.query(
      "INSERT INTO personal_space_deletions(id,target_tenant_id,status) VALUES ('proven','deleted-proven','pending_bytes'),('unknown','deleted-unknown','pending_bytes'),('ambiguous','deleted-ambiguous','pending_bytes')"
    );
    await pool.query(
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at)
      VALUES ('','proven-user','account.credentials.activate','account',$1,'{}',now()-interval '1 minute'),
      ('','proven-user','personal_space.purged','tenant','deleted-proven','{}',now()),
      ('','reused-user','account.credentials.activate','account',$1,'{}',now()-interval '1 minute'),
      ('','reused-user','account.credentials.activate','account',$2,'{}',now()-interval '1 minute'),
      ('','reused-user','personal_space.purged','tenant','deleted-ambiguous','{}',now())`,
      [alice.accountId, bob.accountId]
    );
    const migration = '0087_account_closure.sql';
    await cp(resolve('migrations', migration), join(history, migration));
    await migrate(pool, history, schema);
    expect(
      (await pool.query('SELECT * FROM identity_account_credentials ORDER BY account_id')).rows
    ).toEqual(credentials);
    expect((await pool.query('SELECT * FROM identity_account_sessions ORDER BY id')).rows).toEqual(
      sessions
    );
    expect(
      (await pool.query('SELECT id,target_account_id FROM personal_space_deletions ORDER BY id'))
        .rows
    ).toEqual([
      { id: 'ambiguous', target_account_id: null },
      { id: 'proven', target_account_id: alice.accountId },
      { id: 'unknown', target_account_id: null }
    ]);
    await migrate(pool, resolve('migrations'), schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    const app = await start();
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie: aliceCookie } }))
        .statusCode
    ).toBe(200);
  });
  it('requires fresh account proof and preserves shared resources and historical authors after handover', async () => {
    const { app, pool, register, login, cookieOf } = await world();
    const alice = await register();
    const before = await profile(app, alice);
    const personalTenant = before.contexts[0].tenantId;
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind)
      VALUES('closure-checkpoint-run',$1,'workspace','fixture','closure-checkpoint-run','closure-checkpoint-run','succeeded','{}','{}','{}',1,'null','null',now(),now(),'legacy')`,
      [personalTenant]
    );
    await new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true })).save(
      { tenantId: personalTenant, workspaceId: 'workspace' },
      createWorkingCheckpoint(workingCheckpointFixture('closure-checkpoint-run', personalTenant)),
      0
    );
    const savedMemory = await app.inject({
      method: 'POST',
      url: '/api/v1/memory/records',
      headers: { cookie: alice },
      payload: {
        commandId: 'personal-memory',
        expectedRevision: 0,
        scope: { kind: 'personal', id: before.accountId },
        title: '个人记忆',
        body: 'personal memory must be erased on account closure',
        enabled: true,
        private: false
      }
    });
    expect(savedMemory.statusCode, savedMemory.body).toBe(200);
    const again = cookieOf(await login());
    const incorrect = await app.inject({
      method: 'POST',
      url: '/api/v1/account/close',
      headers: { cookie: alice },
      payload: { ...confirmation, currentPassword: 'wrong' }
    });
    expect(incorrect.statusCode).toBe(401);
    const forged = await app.inject({
      method: 'POST',
      url: '/api/v1/account/close',
      headers: { cookie: alice },
      payload: { ...confirmation, accountId: 'other' }
    });
    expect(forged.statusCode).toBe(400);
    expect(await profile(app, alice)).toEqual(before);
    const bob = await register('bob@example.test');
    const team = await teamWithTwoOwners(app, alice, bob);
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers?scope=platform&resourceTenantId=${team.id}`,
      headers: {
        cookie: await managementCookie(app, alice, confirmation.currentPassword, team.id),
        'x-keeco-credential-audience': 'management'
      },
      payload: { providerKey: 'shared', name: 'Shared', baseUrl: 'https://example.invalid/v1' }
    });
    expect(created.statusCode).toBe(201);
    await pool.query(
      "INSERT INTO artifacts(id,tenant_id,name,media_type,status,created_by) VALUES ('shared-history',$1,'Shared history','text/plain','available',$2)",
      [team.id, team.contextId]
    );
    const preview = await app.inject({
      url: '/api/v1/account/closure-preview',
      headers: { cookie: alice }
    });
    expect(preview.json()).toMatchObject({ blockers: [], sharedHistoryRetained: true });
    const closed = await close(app, alice);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(
      (
        await pool.query('SELECT 1 FROM agent_working_checkpoints WHERE tenant_id=$1', [
          personalTenant
        ])
      ).rowCount
    ).toBe(0);
    expect(
      (
        await pool.query('SELECT 1 FROM memory_records WHERE owner_account_id=$1', [
          before.accountId
        ])
      ).rowCount
    ).toBe(0);
    for (const table of ['memory_versions', 'memory_commands'])
      expect(
        (await pool.query(`SELECT 1 FROM ${table} WHERE record_id=$1`, [savedMemory.json().id]))
          .rowCount
      ).toBe(0);
    expect(closed.headers['set-cookie']).toContain('Max-Age=0');
    const receipt = closed.json().closure;
    expect(
      (await app.inject({ url: `/api/v1/account/closure-status?id=${receipt.id}` })).json()
    ).toEqual({ closure: receipt });
    for (const cookie of [alice, again])
      expect(
        (await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })).statusCode
      ).toBe(401);
    expect((await login()).statusCode).toBe(401);
    for (const table of ['identity_account_credentials', 'identity_account_sessions'])
      expect(
        (await pool.query(`SELECT 1 FROM ${table} WHERE account_id=$1`, [before.accountId]))
          .rowCount
      ).toBe(0);
    expect(
      (await pool.query('SELECT status FROM identity_accounts WHERE id=$1', [before.accountId]))
        .rows[0].status
    ).toBe('disabled');
    expect(
      (await pool.query('SELECT id FROM identity_users WHERE id=$1', [before.contexts[0].id]))
        .rowCount
    ).toBe(0);
    expect(
      (await pool.query('SELECT status FROM identity_users WHERE id=$1', [team.contextId])).rows[0]
        .status
    ).toBe('archived');
    expect(
      (await pool.query("SELECT created_by FROM artifacts WHERE id='shared-history'")).rows[0]
        .created_by
    ).toBe(team.contextId);
    const models = await app.inject({
      url: `/api/v1/model-providers?scope=platform&resourceTenantId=${team.id}`,
      headers: {
        cookie: await managementCookie(app, bob, confirmation.currentPassword, team.id),
        'x-keeco-credential-audience': 'management'
      }
    });
    expect(models.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.json().data.id })])
    );
    const newCookie = await register();
    const newProfile = await profile(app, newCookie);
    expect(newProfile.accountId).not.toBe(before.accountId);
    expect(newProfile.contexts).toHaveLength(1);
    expect(
      (
        await app.inject({
          url: '/api/v1/models/available',
          headers: { cookie: newCookie, 'x-keeco-context': team.contextId }
        })
      ).statusCode
    ).toBe(403);
  });

  it('rechecks ownership under shared tenant locks when two owners close concurrently', async () => {
    const { app, pool, register } = await world();
    const alice = await register();
    const bob = await register('bob@example.test');
    const team = await teamWithTwoOwners(app, alice, bob);
    const results = await Promise.all([close(app, alice), close(app, bob)]);
    expect(results.map((r) => r.statusCode).sort(), results.map((r) => r.body).join('\n')).toEqual([
      200, 409
    ]);
    const blocked = results.find((r) => r.statusCode === 409)!;
    expect(blocked.json().blockers).toContainEqual(
      expect.objectContaining({ code: 'last_administrator', tenantId: team.id })
    );
    const remaining = await pool.query(
      "SELECT m.user_id FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' WHERE m.tenant_id=$1 AND m.status='linked'",
      [team.id]
    );
    expect(remaining.rowCount).toBe(1);
    const survivor = results[0]!.statusCode === 409 ? alice : bob;
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie: survivor } }))
        .statusCode
    ).toBe(200);
    expect((await pool.query('SELECT 1 FROM identity_account_closures')).rowCount).toBe(1);
  });

  it('rechecks the surviving administrator after a tenant lock times out and is retried', async () => {
    const { app, pool, register } = await world({ lockTimeoutMs: 1000 });
    const alice = await register();
    const bob = await register('bob@example.test');
    const team = await teamWithTwoOwners(app, alice, bob);
    const governance = await pool.connect();
    let closing: ReturnType<typeof close> | undefined;
    try {
      await governance.query('BEGIN');
      const pid = (await governance.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await governance.query('SELECT id FROM identity_tenants WHERE id=$1 FOR UPDATE', [team.id]);
      closing = close(app, alice);
      // Both transactions must actually wait on the same lease. A fresh xid
      // proves the first attempt rolled back, including its account proof lock.
      const waitingXid = async () =>
        (
          await pool.query(
            'SELECT backend_xid::text AS xid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) AND backend_xid IS NOT NULL',
            [pid]
          )
        ).rows[0]?.xid as string | undefined;
      let first: string | undefined;
      await expect.poll(async () => (first = await waitingXid()), { interval: 20 }).toBeTruthy();
      await expect
        .poll(
          async () => {
            const xid = await waitingXid();
            return Boolean(xid && xid !== first);
          },
          { interval: 20, timeout: 3500 }
        )
        .toBe(true);
      await governance.query("UPDATE identity_users SET status='suspended' WHERE id=$1", [
        team.bobContext
      ]);
      await governance.query('COMMIT');
      const response = await closing;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().blockers).toContainEqual(
        expect.objectContaining({ code: 'last_administrator', tenantId: team.id })
      );
      expect((await pool.query('SELECT 1 FROM identity_account_closures')).rowCount).toBe(0);
    } finally {
      await governance.query('ROLLBACK');
      governance.release();
      await closing;
    }
  });

  it.each(['57014', '55P03'])(
    'rolls back without retrying a final write that fails with %s',
    async (failureCode) => {
      const { app, pool, register } = await world();
      const alice = await register();
      const before = await profile(app, alice);
      const bob = await register('bob@example.test');
      const team = await teamWithTwoOwners(app, alice, bob);
      await pool.query('CREATE SEQUENCE closure_write_attempt');
      await pool.query(
        `CREATE FUNCTION reject_closure_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN PERFORM nextval('closure_write_attempt');
       RAISE EXCEPTION 'fixture final write failure' USING ERRCODE='${failureCode}'; END $$`
      );
      await pool.query(
        'CREATE TRIGGER reject_closure_fixture BEFORE INSERT ON identity_account_closures FOR EACH ROW EXECUTE FUNCTION reject_closure_fixture()'
      );
      const failed = await close(app, alice);
      expect(failed.statusCode).toBe(500);
      expect(
        (await pool.query('SELECT last_value::int FROM closure_write_attempt')).rows[0].last_value
      ).toBe(1);
      const after = await profile(app, alice);
      expect(after.contexts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: before.contexts[0].id }),
          expect.objectContaining({ id: team.contextId, state: 'active' })
        ])
      );
      expect((await pool.query('SELECT 1 FROM personal_space_deletions')).rowCount).toBe(0);
      expect(
        (
          await pool.query('SELECT 1 FROM identity_account_credentials WHERE account_id=$1', [
            before.accountId
          ])
        ).rowCount
      ).toBe(1);
      await pool.query('DROP TRIGGER reject_closure_fixture ON identity_account_closures');
      expect((await close(app, alice)).statusCode).toBe(200);
    }
  );

  it('tracks earlier personal-space bytes after recreation and completes only after the cleanup owner succeeds', async () => {
    const { app, pool, register } = await world({ attachmentsAvailable: false });
    const cookie = await register();
    const before = await profile(app, cookie);
    await pool.query(
      "INSERT INTO artifacts(id,tenant_id,name,media_type,status,blob_key,created_by) VALUES ('old-private-artifact',$1,'Private','text/plain','available','private/old',$2)",
      [before.contexts[0].tenantId, before.contexts[0].id]
    );
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    expect(deleted.statusCode, deleted.body).toBe(202);
    const oldReceipt = deleted.json().deletion;
    expect(
      (await app.inject({ url: `/api/v1/account/deletion-status?id=${oldReceipt.id}` })).json()
    ).toEqual({ deletion: oldReceipt });
    expect(
      (
        await pool.query('SELECT target_account_id FROM personal_space_deletions WHERE id=$1', [
          oldReceipt.id
        ])
      ).rows[0].target_account_id
    ).toBe(before.accountId);
    // The next authenticated workspace visit provisions the owner's storage lazily.
    const recreated = await app.inject({ url: '/api/v1/me', headers: { cookie } });
    expect(recreated.statusCode, recreated.body).toBe(200);
    expect(recreated.json().tenantId).not.toBe(before.contexts[0].tenantId);
    expect((await profile(app, cookie)).accountId).toBe(before.accountId);
    const closed = await close(app, cookie);
    expect(closed.statusCode, closed.body).toBe(202);
    const receipt = closed.json().closure;
    expect(receipt.status).toBe('pending_bytes');
    expect(
      (
        await pool.query('SELECT 1 FROM identity_account_closure_deletions WHERE closure_id=$1', [
          receipt.id
        ])
      ).rowCount
    ).toBe(2);
    const unavailable = new PersonalSpaceCleanup(pool, null, null);
    await expect(unavailable.runOnce()).rejects.toThrow('remains pending');
    const blobs = new InMemoryBlobStore();
    blobs.blobs.set('private/old', Buffer.from('private data'));
    blobs.staging.set('old-private-artifact', Buffer.from('staging'));
    const restarted = new PersonalSpaceCleanup(pool, blobs, null);
    await restarted.runOnce();
    expect(blobs.blobs.size).toBe(0);
    expect(blobs.staging.size).toBe(0);
    expect(
      (await app.inject({ url: `/api/v1/account/closure-status?id=${receipt.id}` })).json()
    ).toEqual({ closure: { id: receipt.id, status: 'completed' } });
    expect((await app.inject({ url: '/api/v1/account/closure-preview' })).statusCode).toBe(401);
    expect(
      (await app.inject({ url: '/api/v1/account/closure-status?id=not-a-receipt' })).statusCode
    ).toBe(404);
  });

  it('does not guess ownership of pending historical deletions and supports accounts without personal spaces', async () => {
    const { app, pool, register } = await world();
    const cookie = await register();
    await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    await pool.query(
      "INSERT INTO personal_space_deletions(id,target_tenant_id,status) VALUES ('unmapped-history','old-deleted-space','pending_bytes')"
    );
    const refused = await close(app, cookie);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().blockers).toEqual([{ code: 'historical_cleanup_unresolved' }]);
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })).statusCode
    ).toBe(200);
    await new PersonalSpaceCleanup(pool, null, null).runOnce();
    expect((await close(app, cookie)).statusCode).toBe(200);
  });

  it('requires enterprise administrator handover without allowing managed credentials to close the account', async () => {
    const { app, pool, register, store, cookieName } = await world();
    const cookie = await register();
    const owner = await profile(app, cookie);
    const enterpriseId = configSchema.parse({}).runtime.tenantId;
    const user = { id: newEntityId(), tenantId: enterpriseId, email: 'managed@example.test' };
    // A proven enterprise directory membership has no separate account credential.
    // Recreate its historical managed session to exercise rejection and cleanup.
    const legacyToken = newSessionToken();
    await pgTransaction(pool, async (client) => {
      await client.query(
        "INSERT INTO identity_tenants(id,name,status) VALUES ($1,'Organization','active') ON CONFLICT(id) DO NOTHING",
        [enterpriseId]
      );
      await client.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
          VALUES($1,$2,$3,'Managed','active','["tenant_admin"]',$4,now(),now())`,
        [user.id, enterpriseId, user.email, await hashPassword('managed-password-123')]
      );
      await client.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
        [user.id]
      );
      await client.query(
        'INSERT INTO identity_account_memberships(account_id,user_id,tenant_id) VALUES ($1,$2,$3)',
        [owner.accountId, user.id, enterpriseId]
      );
      await client.query(
        "INSERT INTO identity_sessions(id,user_id,tenant_id,token_hash,created_at,expires_at) VALUES ($1,$2,$3,$4,now(),now()+interval '1 day')",
        [newEntityId(), user.id, enterpriseId, hashSessionToken(legacyToken)]
      );
    });
    const managedLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'managed-password-123' }
    });
    expect(managedLogin.statusCode).toBe(401);
    const managedCookie = `${cookieName}=${legacyToken}`;
    expect((await close(app, managedCookie)).statusCode).toBe(401);
    const refused = await close(app, cookie);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().blockers).toContainEqual({
      code: 'last_administrator',
      contextId: user.id,
      tenantId: user.tenantId
    });
    await store.createUser({
      id: 'successor',
      tenantId: enterpriseId,
      email: 'successor@example.test',
      displayName: 'Successor',
      roles: ['tenant_admin'],
      passwordHash: 'unusable:test'
    });
    const competing = await pool.connect();
    let racingClosure: ReturnType<typeof close> | undefined;
    try {
      await competing.query('BEGIN');
      const pid = (await competing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!.pid;
      await competing.query("SELECT id FROM identity_users WHERE id='successor' FOR UPDATE");
      racingClosure = close(app, cookie);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',
                [pid]
              )
            ).rowCount,
          { timeout: 5000 }
        )
        .toBeGreaterThan(0);
      await competing.query("UPDATE identity_users SET status='suspended' WHERE id='successor'");
      await competing.query('COMMIT');
      const result = await racingClosure;
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().blockers).toContainEqual(
        expect.objectContaining({ code: 'last_administrator' })
      );
    } finally {
      await competing.query('ROLLBACK');
      competing.release();
      await racingClosure;
    }
    await store.setUserStatus('successor', 'active', new Date().toISOString());
    expect((await close(app, cookie)).statusCode).toBe(200);
    expect((await store.getUser(user.id))?.status).toBe('archived');
    expect((await store.getUser('successor'))?.status).toBe('active');
    expect(
      (await pool.query('SELECT 1 FROM identity_sessions WHERE user_id=$1', [user.id])).rowCount
    ).toBe(0);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: managedCookie } })).statusCode
    ).toBe(401);
  });

  it('refuses active personal uploads without cancelling work or revoking the account', async () => {
    const { app, pool, register } = await world();
    const cookie = await register();
    const before = await profile(app, cookie);
    await pool.query(
      "INSERT INTO artifacts(id,tenant_id,name,media_type,status,created_by) VALUES ('upload-in-flight',$1,'Active','text/plain','uploading',$2)",
      [before.contexts[0].tenantId, before.contexts[0].id]
    );
    const response = await close(app, cookie);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().code).toBe('personal_space_busy');
    expect(await profile(app, cookie)).toEqual(before);
    expect(
      (await pool.query("SELECT status FROM artifacts WHERE id='upload-in-flight'")).rows[0].status
    ).toBe('uploading');
    expect((await pool.query('SELECT 1 FROM identity_account_closures')).rowCount).toBe(0);
  });
});
