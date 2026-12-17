import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  CloudPeerSessionAuthorization,
  type CloudPeerSessionBinding
} from '../packages/identity/src/peer-session-authorization.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

it('holds the authorizing rows across a remote commit so revocation and a device block wait, then refuses the next operation', async () => {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Independent test database required');
  const schema = 'peercommit_' + newEntityId().replaceAll('-', '');
  const pool = createPool(
    { ...boundedTestDatabase(loaded.database, schema), maxConnections: 3 },
    () => {}
  );
  const binding = {
    accountId: newEntityId(),
    deviceId: newEntityId(),
    pairingId: newEntityId(),
    grantId: newEntityId(),
    sessionId: newEntityId(),
    instanceId: newEntityId(),
    revision: 1,
    credentialGeneration: 1
  };
  const proof = {
    kind: 'account-session' as const,
    accountId: binding.accountId,
    sessionId: newEntityId()
  };
  let release: (() => void) | undefined;
  let running: Promise<unknown> | undefined;
  let revoking: Promise<unknown> | undefined;
  let blocking: Promise<unknown> | undefined;
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // Storage-only boundary test; no model execution. Minimal authoritative rows.
    await pool.query(`CREATE TABLE identity_trust_clock(singleton integer PRIMARY KEY,floor timestamptz);
      CREATE TABLE identity_accounts(id text PRIMARY KEY,status text,authentication_mode text,owner_user_id text);
      CREATE TABLE identity_users(id text PRIMARY KEY,tenant_id text,status text);
      CREATE TABLE identity_account_memberships(account_id text,user_id text,tenant_id text,status text);
      CREATE TABLE identity_tenants(id text PRIMARY KEY,status text,sso_required boolean);
      CREATE TABLE identity_system_instances(id text PRIMARY KEY,slot text UNIQUE);
      CREATE TABLE identity_account_credentials(account_id text PRIMARY KEY,email text,display_name text,version integer);
      CREATE TABLE identity_account_sessions(id text PRIMARY KEY,account_id text,credential_version integer,device_id text,revoked_at timestamptz,expires_at timestamptz);
      CREATE TABLE identity_login_devices(id text PRIMARY KEY,account_id text,blocked_at timestamptz);
      CREATE TABLE identity_device_credential_generations(device_id text,generation integer,issued_via text,retired_at timestamptz,expires_at timestamptz);
      CREATE TABLE identity_pairing_invitations(id text PRIMARY KEY,account_id text,consumed_device_id text,purpose text,revoked_at timestamptz);
      CREATE TABLE identity_device_session_grants(id text PRIMARY KEY,account_id text,device_id text,pairing_id text,resource_id text,revision integer,revoked_at timestamptz,expires_at timestamptz,scope_json jsonb);
      CREATE TABLE identity_audit_log(tenant_id text,actor_user_id text,actor_kind text CHECK(actor_kind IN ('user','service','account','host')),actor_subject_id text,action text,resource_type text,resource_id text,payload jsonb,created_at timestamptz);
      CREATE TABLE committed_effects(id text PRIMARY KEY);`);
    const ownerId = newEntityId();
    const tenantId = newEntityId();
    await pool.query("INSERT INTO identity_accounts VALUES($1,'active','account',$2)", [
      binding.accountId,
      ownerId
    ]);
    await pool.query("INSERT INTO identity_users VALUES($1,$2,'active')", [ownerId, tenantId]);
    await pool.query("INSERT INTO identity_account_memberships VALUES($1,$2,$3,'linked')", [
      binding.accountId,
      ownerId,
      tenantId
    ]);
    await pool.query("INSERT INTO identity_tenants VALUES($1,'active',false)", [tenantId]);
    await pool.query("INSERT INTO identity_system_instances VALUES($1,'local')", [
      binding.instanceId
    ]);
    await pool.query("INSERT INTO identity_account_credentials VALUES($1,'a@example.test','A',1)", [
      binding.accountId
    ]);
    await pool.query(
      "INSERT INTO identity_account_sessions VALUES($1,$2,1,NULL,NULL,now()+interval '1 hour')",
      [proof.sessionId, binding.accountId]
    );
    await pool.query('INSERT INTO identity_login_devices VALUES($1,$2,NULL)', [
      binding.deviceId,
      binding.accountId
    ]);
    await pool.query(
      "INSERT INTO identity_device_credential_generations VALUES($1,1,$2,NULL,now()+interval '1 hour')",
      [binding.deviceId, 'pairing:' + binding.pairingId]
    );
    await pool.query(
      "INSERT INTO identity_pairing_invitations VALUES($1,$2,$3,'device-connect',NULL)",
      [binding.pairingId, binding.accountId, binding.deviceId]
    );
    await pool.query(
      "INSERT INTO identity_device_session_grants VALUES($1,$2,$3,$4,$5,1,NULL,now()+interval '1 hour',$6)",
      [
        binding.grantId,
        binding.accountId,
        binding.deviceId,
        binding.pairingId,
        binding.instanceId,
        JSON.stringify({
          session: { sessionIds: [binding.sessionId], actions: ['read', 'control.stop'] }
        })
      ]
    );
    const authorization = new CloudPeerSessionAuthorization(postgresIsolatedEngine(pool));
    const device = {
      kind: 'device-resource' as const,
      accountId: binding.accountId,
      deviceId: binding.deviceId,
      generation: 1
    };
    const create = (pairingId = binding.pairingId) =>
      authorization.withSessionCreation(
        device,
        binding.instanceId,
        pairingId,
        async (actor) => actor
      );
    await expect(create(binding.grantId)).rejects.toThrow('peer_resource_denied');
    expect(await create()).toEqual({ userId: ownerId, tenantId });
    await pool.query("UPDATE identity_account_memberships SET status='unlinked'");
    await expect(create()).rejects.toThrow('peer_resource_denied');
    await pool.query("UPDATE identity_account_memberships SET status='linked'");
    const guardInput = (target: CloudPeerSessionBinding) =>
      postgresEngine(pool).transact((tx) => authorization.guardInputCommit(tx, target));
    const accountInput = {
      ...binding,
      grantId: binding.pairingId,
      authorization: 'account-device' as const
    };
    await guardInput(accountInput);
    await expect(guardInput(binding)).rejects.toThrow('peer_resource_denied');
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    running = authorization.guard(binding, 'control.stop', async () => {
      entered();
      await gate;
      await pool.query('INSERT INTO committed_effects VALUES($1)', [newEntityId()]);
    });
    await Promise.race([ready, running]);
    const settled: string[] = [];
    revoking = authorization.revoke(proof, binding.grantId).then(() => settled.push('revoke'));
    // A writer outside the store takes no pairing key; only the row hold makes it wait.
    blocking = postgresEngine(pool)
      .query('UPDATE identity_login_devices SET blocked_at=now() WHERE id=?', [binding.deviceId])
      .then(() => settled.push('block'));
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_locks WHERE relation='identity_login_devices'::regclass
         AND mode='RowExclusiveLock' AND cardinality(pg_blocking_pids(pid))>0`
            )
          ).rowCount
      )
      .toBe(1);
    expect(pool.waitingCount).toBe(0);
    expect(settled).toEqual([]);
    expect(
      (
        await pool.query('SELECT revoked_at FROM identity_device_session_grants WHERE id=$1', [
          binding.grantId
        ])
      ).rows[0].revoked_at
    ).toBeNull();
    release?.();
    await running;
    await Promise.all([revoking, blocking]);
    expect(settled.sort()).toEqual(['block', 'revoke']);
    expect((await pool.query('SELECT * FROM committed_effects')).rowCount).toBe(1);
    await expect(create()).rejects.toThrow('peer_not_authorized');
    await expect(guardInput(accountInput)).rejects.toThrow('peer_not_authorized');
    await expect(
      authorization.guard(binding, 'control.stop', async () => {
        throw new Error('must not dispatch');
      })
    ).rejects.toThrow('peer_not_authorized');
    const audit = (await pool.query("SELECT * FROM identity_audit_log WHERE actor_kind='host'"))
      .rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_kind).toBe('host');
    expect(audit[0].actor_subject_id).toBe(binding.deviceId);
    expect(audit[0].payload.source).toBe('peer-device');
  } finally {
    release?.();
    await Promise.allSettled([running, revoking, blocking]);
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  }
}, 30000);
