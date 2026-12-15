import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import {
  SqlConnectionCoreStore,
  type AuthAttemptRecord,
  type AuthorizationCommit
} from '@keeco/connections';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { openRuntimePluginControls } from '../apps/api/src/runtime-plugin-management.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const path = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(path) ? it : it.skip;
test('fences delayed admission and publication against shared PostgreSQL control intent', async () => {
  const config = await loadConfig(path);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `auth_control_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const other = createPool(database, () => {});
  try {
    await migrateTestSchema(pool, schema);
    const core = new SqlConnectionCoreStore(postgresIsolatedEngine(pool));
    const controls = await openRuntimePluginControls({ pool }, 'isolated-control');
    const methodControl = (await controls.authorizationSnapshot('keeco.auth.device-code'))!;
    const app = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: newEntityId(),
      tenantId: null,
      redirectUris: []
    });
    const external = await core.upsertExternalAccount({
      providerId: 'github',
      providerAppId: app.appId,
      subject: newEntityId(),
      label: 'Isolated',
      tenantKey: null
    });
    const attempt: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'> = {
      attemptId: newEntityId(),
      tenantId: newEntityId(),
      userId: newEntityId(),
      initiatorKind: 'account',
      providerId: 'github',
      providerAppId: app.appId,
      authMethod: 'device-code',
      methodControl,
      connectionId: null,
      connectionSnapshot: null,
      requestedScopes: [],
      stateHash: null,
      returnTo: null,
      status: 'pending',
      failureCode: null,
      lastStep: null,
      leaseOwner: null,
      leaseUntil: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    await core.insertAttempt(attempt);
    const credentials = new SqlCredentialStore(
      postgresIsolatedEngine(pool),
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const connectionId = newEntityId();
    const commit: AuthorizationCommit = {
      attemptId: attempt.attemptId,
      methodControl,
      leaseOwner: null,
      now: new Date().toISOString(),
      expected: null,
      credential: await credentials.prepareRecord(
        attempt.tenantId,
        credentialKey('connection', connectionId),
        { token: 'isolated' }
      ),
      connection: {
        connectionId,
        tenantId: attempt.tenantId,
        userId: attempt.userId,
        providerId: 'github',
        providerAppId: app.appId,
        externalAccountId: external.id,
        authMethod: 'device-code',
        grantedScopes: [],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: null
      }
    };
    const locker = await other.connect();
    let publishing: Promise<unknown> | undefined;
    let admitting: Promise<unknown> | undefined;
    let writingSecret: Promise<unknown> | undefined;
    const secret = {
      attemptId: attempt.attemptId,
      tenantId: attempt.tenantId,
      methodId: attempt.authMethod,
      leaseOwner: null,
      expectedRevision: 0,
      methodControl,
      credential: await credentials.prepareRecord(
        attempt.tenantId,
        credentialKey('connection-attempt', attempt.attemptId),
        { code: 'secret-before-stop' }
      )
    };
    const lateId = newEntityId();
    try {
      await locker.query('BEGIN');
      await locker.query(
        "UPDATE runtime_plugin_controls SET enabled=0,revision=1,phase='changing' WHERE plugin_key='keeco.auth.device-code'"
      );
      writingSecret = core.commitAttemptSecret(secret).catch((error: unknown) => error);
      publishing = core.commitAuthorization(commit).catch((error: unknown) => error);
      admitting = core
        .insertAttempt({ ...attempt, attemptId: lateId })
        .catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await locker.query('COMMIT');
      expect(await publishing).toMatchObject({ code: 'connection_core_conflict' });
      expect(await admitting).toMatchObject({ code: 'connection_core_conflict' });
      expect(await writingSecret).toMatchObject({ code: 'connection_core_conflict' });
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await Promise.allSettled([publishing, admitting, writingSecret]);
    }
    expect(await core.attemptOf(lateId)).toBeNull();
    expect((await core.attemptOf(attempt.attemptId))?.status).toBe('pending');
    expect(await core.connectionOf(connectionId)).toBeNull();
    expect((await core.attemptOf(attempt.attemptId))?.secretRevision).toBe(0);
    expect(
      await credentials.readRecord(
        attempt.tenantId,
        credentialKey('connection-attempt', attempt.attemptId)
      )
    ).toBeUndefined();
    expect(
      await credentials.readRecord(attempt.tenantId, credentialKey('connection', connectionId))
    ).toBeUndefined();
    await other.query(
      "UPDATE runtime_plugin_controls SET enabled=1,revision=2,phase='idle' WHERE plugin_key='keeco.auth.device-code'"
    );
    const newControl = (await controls.authorizationSnapshot('keeco.auth.device-code'))!;
    await expect(
      core.insertAttempt({ ...attempt, attemptId: newEntityId() })
    ).rejects.toMatchObject({ code: 'connection_core_conflict' });
    await expect(
      core.commitAuthorization({ ...commit, methodControl: null })
    ).rejects.toMatchObject({ code: 'connection_core_conflict' });
    await expect(
      core.commitAuthorization({ ...commit, methodControl: newControl })
    ).rejects.toMatchObject({ code: 'connection_core_conflict' });
    const currentId = newEntityId();
    await core.insertAttempt({ ...attempt, attemptId: currentId, methodControl: newControl });
    const currentSecret = {
      ...secret,
      attemptId: currentId,
      methodControl: newControl,
      credential: await credentials.prepareRecord(
        attempt.tenantId,
        credentialKey('connection-attempt', currentId),
        { code: 'fresh' }
      )
    };
    await expect(
      core.commitAttemptSecret({ ...currentSecret, methodControl: null })
    ).rejects.toMatchObject({ code: 'connection_core_conflict' });
    await core.commitAttemptSecret(currentSecret);
    await expect(core.commitAttemptSecret(currentSecret)).rejects.toMatchObject({
      code: 'connection_core_conflict'
    });
    expect((await core.attemptOf(currentId))?.secretRevision).toBe(1);
    expect(
      await credentials.readRecord(attempt.tenantId, credentialKey('connection-attempt', currentId))
    ).toEqual({ code: 'fresh' });
    const leaseUntil = new Date(Date.now() + 600).toISOString();
    expect(await core.tryAcquireAttemptLease(currentId, 'secret-writer', leaseUntil)).toBe(true);
    const secretLock = await other.connect();
    let lateSecret: Promise<unknown> | undefined;
    try {
      await secretLock.query('BEGIN');
      await secretLock.query(
        "UPDATE credential_records SET updated_at=updated_at WHERE scope='connection-attempt' AND record_id=$1",
        [currentId]
      );
      lateSecret = core
        .commitAttemptSecret({ ...currentSecret, leaseOwner: 'secret-writer', expectedRevision: 1 })
        .catch((error: unknown) => error);
      let waiting = false;
      for (let poll = 0; poll < 40; poll++) {
        const lock = await other.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND wait_event_type='Lock' AND query LIKE $1",
          // The store writes through its search_path, so the statement names no schema.
          ['INSERT INTO credential_records%']
        );
        if (lock.rows.length) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Date.parse(leaseUntil) - Date.now()) + 40)
      );
      await secretLock.query('COMMIT');
      expect(await lateSecret).toMatchObject({ code: 'connection_core_conflict' });
    } finally {
      await secretLock.query('ROLLBACK');
      secretLock.release();
      await lateSecret;
    }
    expect((await core.attemptOf(currentId))?.secretRevision).toBe(1);
    await core.updateAttempt(currentId, { leaseOwner: null, leaseUntil: null });
    const methodAttempts = await core.listMethodAttemptsToCancel('device-code', newControl);
    expect(methodAttempts.map((record) => record.attemptId)).toEqual(
      expect.arrayContaining([attempt.attemptId, currentId])
    );
    expect(
      await core.listMethodAttemptsToCancel('device-code', {
        ...newControl,
        scopeKey: 'different-scope'
      })
    ).toEqual([]);
    expect(
      (
        await core.commitAuthorization({
          ...commit,
          attemptId: currentId,
          methodControl: newControl
        })
      ).connectionId
    ).toBe(connectionId);
  } finally {
    await other.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
