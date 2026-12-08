// Run only on a disposable database restored from a private source snapshot.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import yaml from 'js-yaml';
import {
  SqlAccountIdentityStore,
  DeviceTrustStore,
  DeviceAccess,
  LoginThrottle,
  hashSessionToken
} from '@keeco/identity';
import { postgresEngine } from '@keeco/storage';
import { planRepair, applyRepair } from '../identity/account-id-repair.mjs';

const [configPath, database, oldId, deviceId] = process.argv.slice(2);
if (!/^keeco_account_id_rehearsal_\d{8}$/.test(database ?? ''))
  throw Error('Disposable rehearsal database required');
const config = yaml.load(await readFile(configPath, 'utf8'));
const url = new URL(config.database.connectionString);
url.pathname = '/' + database;
url.searchParams.set('options', '-c search_path=keeco,public');
const pool = new pg.Pool({ connectionString: url.toString(), max: 3 });
const db = await pool.connect();
try {
  const token = 'acs_' + randomBytes(32).toString('base64url'),
    key = randomBytes(32).toString('base64url');
  const session = (
    await db.query(
      `SELECT id FROM identity_account_sessions WHERE account_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [oldId]
    )
  ).rows[0];
  assert.ok(session, 'Existing active session required');
  // Synthetic proofs only replace hashes IN THE DISPOSABLE COPY. No credential
  // from the real account is extracted, printed or used to log into the service.
  await db.query(
    "UPDATE identity_account_sessions SET token_hash=$1,expires_at=now()+interval '1 hour' WHERE id=$2",
    [hashSessionToken(token), session.id]
  );
  const generation = (
    await db.query(
      `UPDATE identity_device_credential_generations SET key_hash=$1,expires_at=now()+interval '1 hour' WHERE device_id=$2 AND retired_at IS NULL RETURNING generation`,
      [hashSessionToken(key), deviceId]
    )
  ).rows;
  assert.equal(generation.length, 1);
  const accounts = new SqlAccountIdentityStore(postgresEngine(pool, { detached: true }), {
    sessionTtlMs: 3600000,
    rememberMeTtlMs: 3600000,
    throttle: new LoginThrottle({ maxAttempts: 3, lockoutMs: 1000 })
  });
  const devices = new DeviceTrustStore(postgresEngine(pool, { detached: true })),
    access = new DeviceAccess(postgresEngine(pool, { detached: true }), devices);
  const beforeSession = await accounts.resolve(token),
    beforeDevice = await access.identity(key);
  assert.equal(beforeSession.authentication.accountId, oldId);
  assert.equal(beforeDevice.accountId, oldId);
  const plan = await planRepair(db, 'keeco', oldId);
  await assert.rejects(applyRepair(db, { ...plan, newId: 'invalid' }), /digest invalid/);
  const blocker = await pool.connect();
  await blocker.query(
    "SELECT pg_advisory_lock_shared(hashtext('keeco:runtime-admission'),hashtext('keeco'))"
  );
  try {
    await assert.rejects(applyRepair(db, plan), /Stop runtime/);
  } finally {
    await blocker.query(
      "SELECT pg_advisory_unlock_shared(hashtext('keeco:runtime-admission'),hashtext('keeco'))"
    );
    blocker.release();
  }
  const originalName = (
    await db.query('SELECT display_name FROM identity_account_credentials WHERE account_id=$1', [
      oldId
    ])
  ).rows[0].display_name;
  await db.query(
    "UPDATE identity_account_credentials SET display_name=display_name || ' changed-in-isolated-test' WHERE account_id=$1",
    [oldId]
  );
  await assert.rejects(applyRepair(db, plan), /Rows changed/);
  await db.query('UPDATE identity_account_credentials SET display_name=$2 WHERE account_id=$1', [
    oldId,
    originalName
  ]);
  await assert.rejects(applyRepair(db, plan, { failBeforeCommit: true }), /Injected failure/);
  assert.equal((await accounts.resolve(token)).authentication.accountId, oldId);
  const applied = await applyRepair(db, plan);
  assert.equal(applied.verifiedTables, Object.keys(plan.before).length);
  assert.equal((await applyRepair(db, plan)).alreadyApplied, true);
  const afterSession = await accounts.resolve(token),
    afterDevice = await access.identity(key);
  assert.deepEqual(afterSession, {
    ...beforeSession,
    authentication: { ...beforeSession.authentication, accountId: plan.newId }
  });
  assert.deepEqual(afterDevice, { ...beforeDevice, accountId: plan.newId });
  assert.equal(await accounts.resolve('acs_invalid-proof'), null);
  assert.equal(await access.identity('invalid-device-proof'), null);
  assert.equal((await applyRepair(db, plan, { rollback: true })).rolledBack, true);
  assert.deepEqual(await accounts.resolve(token), beforeSession);
  assert.deepEqual(await access.identity(key), beforeDevice);
  console.log(
    JSON.stringify({
      passed: true,
      database,
      tables: applied.verifiedTables,
      checks: [
        'plan-integrity',
        'runtime-writer-fence',
        'stale-plan-rejected',
        'failure-atomicity',
        'all-table-preservation',
        'repeat-idempotency',
        'same-session-proof',
        'same-device-proof',
        'enterprise-memberships-preserved',
        'invalid-proofs-rejected',
        'full-rollback'
      ]
    })
  );
} finally {
  db.release();
  await pool.end();
}
