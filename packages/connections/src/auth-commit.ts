import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { EngineValue, StorageTransaction } from '@keeco/storage/driver';
import type { ConnectionIndexRecord } from './connection-core-store.js';
import {
  attemptLease,
  exactlyOne,
  held,
  holdMethodControl,
  liveNow,
  publishCredential,
  requireAttemptControl,
  requireAttemptSnapshot
} from './commit-guards.js';

export interface AuthMethodControlSnapshot {
  readonly scopeKey: string;
  readonly key: string;
  readonly revision: number;
}

/** All values come from the trusted auth engine, never from a client request. */
export interface AuthorizationCommit {
  readonly methodControl?: AuthMethodControlSnapshot | null;
  readonly attemptId: string;
  readonly leaseOwner: string | null;
  readonly now: string;
  readonly connection: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>;
  readonly expected: {
    readonly revision: number;
    readonly status: ConnectionIndexRecord['status'];
  } | null;
  readonly credential: PreparedCredentialRecord;
}

const APP_MATCH = '(provider_app_id=? OR (provider_app_id IS NULL AND CAST(? AS TEXT) IS NULL))';

/**
 * Completes the attempt and publishes the connection with its sealed
 * credential. Every row the commit depends on is written first, so it cannot
 * change before the transaction ends; the lease and expiry are read again at
 * the end, because the writes in between may have waited.
 */
export async function commitAuthorization(
  tx: StorageTransaction,
  input: AuthorizationCommit
): Promise<Record<string, EngineValue>> {
  const c = input.connection;
  const appLess =
    c.providerAppId === null && c.externalAccountId === null && c.authMethod === 'secret-input';
  if (
    input.credential.tenantId !== c.tenantId ||
    input.credential.key !== credentialKey('connection', c.connectionId) ||
    !input.credential.sealedPayload ||
    c.status !== 'active' ||
    (!appLess && (!c.providerAppId || !c.externalAccountId)) ||
    !Number.isFinite(Date.parse(input.now)) ||
    !Number.isSafeInteger(c.credentialRevision) ||
    c.credentialRevision < 1 ||
    (input.expected !== null &&
      (!Number.isSafeInteger(input.expected.revision) || input.expected.revision < 1)) ||
    c.credentialRevision !== (input.expected?.revision ?? 0) + 1 ||
    input.expected?.status === 'revoke_pending'
  )
    throw new Error('invalid_authorization_commit');
  if (input.methodControl) await holdMethodControl(tx, input.methodControl);
  const admitted = attemptLease(input.leaseOwner, liveNow());
  const attempt = await exactlyOne(
    tx,
    `UPDATE connection_auth_attempts SET status='completed', updated_at=?
      WHERE id=? AND status='pending' AND tenant_id=? AND user_id=? AND provider_id=?
      AND ${APP_MATCH} AND auth_method=?
      AND (connection_id IS NULL OR connection_id=?) AND ${admitted.sql}
      RETURNING connection_id, connection_snapshot, method_control`,
    [
      input.now,
      input.attemptId,
      c.tenantId,
      c.userId,
      c.providerId,
      c.providerAppId,
      c.providerAppId,
      c.authMethod,
      c.connectionId,
      ...admitted.params
    ]
  );
  if (attempt['connection_id'] !== null)
    requireAttemptSnapshot(attempt['connection_snapshot'], input.expected);
  requireAttemptControl(attempt['method_control'], input.methodControl);
  if (!appLess) {
    await held(
      tx,
      `SELECT id FROM connection_provider_apps WHERE id=? AND provider_id=? AND status='active'`,
      [c.providerAppId, c.providerId]
    );
    await held(
      tx,
      `SELECT id FROM connection_external_accounts
        WHERE id=? AND provider_app_id=? AND provider_id=?`,
      [c.externalAccountId, c.providerAppId, c.providerId]
    );
  }
  if (input.expected)
    await exactlyOne(
      tx,
      `UPDATE connections SET status='active', refresh_lease_owner=NULL, refresh_lease_until=NULL,
        refresh_retry_at=NULL, granted_scopes=?, expires_at=?, external_account_id=?,
        credential_revision=?, updated_at=?, auth_method=?, display_label=?
        WHERE id=? AND tenant_id=? AND user_id=? AND provider_id=? AND ${APP_MATCH}
        AND status=? AND credential_revision=?
        AND (external_account_id IS NULL OR external_account_id=?) RETURNING id`,
      [
        JSON.stringify(c.grantedScopes),
        c.expiresAt,
        c.externalAccountId,
        c.credentialRevision,
        input.now,
        c.authMethod,
        c.displayLabel ?? null,
        c.connectionId,
        c.tenantId,
        c.userId,
        c.providerId,
        c.providerAppId,
        c.providerAppId,
        input.expected.status,
        input.expected.revision,
        c.externalAccountId
      ]
    );
  else
    await exactlyOne(
      tx,
      `INSERT INTO connections (id,tenant_id,user_id,provider_id,provider_app_id,external_account_id,
        auth_method,granted_scopes,enabled_operations,status,credential_revision,expires_at,
        created_at,updated_at,display_label)
        VALUES (?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?) RETURNING id`,
      [
        c.connectionId,
        c.tenantId,
        c.userId,
        c.providerId,
        c.providerAppId,
        c.externalAccountId,
        c.authMethod,
        JSON.stringify(c.grantedScopes),
        JSON.stringify(c.enabledOperations),
        c.credentialRevision,
        c.expiresAt,
        input.now,
        input.now,
        c.displayLabel ?? null
      ]
    );
  await publishCredential(
    tx,
    {
      tenantId: c.tenantId,
      scope: 'connection',
      id: c.connectionId,
      sealedPayload: input.credential.sealedPayload
    },
    input.now
  );
  await tx.query(
    `DELETE FROM credential_records WHERE tenant_id=? AND scope='connection-attempt' AND record_id=?`,
    [c.tenantId, input.attemptId]
  );
  const committed = attemptLease(input.leaseOwner, liveNow());
  await exactlyOne(
    tx,
    `UPDATE connection_auth_attempts SET connection_id=?, lease_owner=NULL, lease_until=NULL
      WHERE id=? AND status='completed' AND ${committed.sql} RETURNING id`,
    [c.connectionId, input.attemptId, ...committed.params]
  );
  return exactlyOne(tx, 'SELECT * FROM connections WHERE id=?', [c.connectionId]);
}
