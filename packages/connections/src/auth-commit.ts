import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { SqliteDriverStatement } from '@keeco/storage/driver';
import type { ConnectionIndexRecord } from './connection-core-store.js';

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

/** Fixed, parameterized transaction plan shared by the SQLite and PG adapters. */
export function authorizationCommitStatements(
  input: AuthorizationCommit,
  table: (name: string) => string,
  clock: 'sqlite' | 'postgres'
): SqliteDriverStatement[] {
  const c = input.connection;
  const liveNow =
    clock === 'postgres' ? 'clock_timestamp()' : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const appLess =
    c.providerAppId === null && c.externalAccountId === null && c.authMethod === 'secret-input';
  const appMatch = clock === 'postgres' ? 'IS NOT DISTINCT FROM' : 'IS';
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
  const statement = (sql: string, params: (string | number | null)[]): SqliteDriverStatement => ({
    sql,
    params,
    expectRows: 1
  });
  const statements = [
    statement(
      `UPDATE ${table('connection_auth_attempts')} SET status='completed', updated_at=?
      WHERE id=? AND status='pending' AND tenant_id=? AND user_id=? AND provider_id=? AND provider_app_id ${appMatch} ? AND auth_method=?
      AND (connection_id IS NULL OR (connection_id=? AND CAST(connection_snapshot ->> 'revision' AS BIGINT)=CAST(? AS BIGINT) AND connection_snapshot ->> 'status'=?))
      AND (method_control IS NULL OR (method_control ->> 'scopeKey'=? AND method_control ->> 'key'=? AND CAST(method_control ->> 'revision' AS BIGINT)=CAST(? AS BIGINT)))
      AND (expires_at IS NULL OR expires_at>${liveNow})
      AND ((lease_owner IS NULL AND CAST(? AS TEXT) IS NULL) OR (lease_owner=? AND lease_until>${liveNow})) RETURNING id`,
      [
        input.now,
        input.attemptId,
        c.tenantId,
        c.userId,
        c.providerId,
        c.providerAppId,
        c.authMethod,
        c.connectionId,
        input.expected?.revision ?? null,
        input.expected?.status ?? null,
        input.methodControl?.scopeKey ?? null,
        input.methodControl?.key ?? null,
        input.methodControl?.revision ?? null,
        input.leaseOwner,
        input.leaseOwner
      ]
    )
  ];
  if (!appLess)
    statements.push(
      statement(
        `SELECT id FROM ${table('connection_provider_apps')} WHERE id=? AND provider_id=? AND status='active'`,
        [c.providerAppId, c.providerId]
      ),
      statement(
        `SELECT id FROM ${table('connection_external_accounts')} WHERE id=? AND provider_app_id=? AND provider_id=?`,
        [c.externalAccountId, c.providerAppId, c.providerId]
      )
    );
  if (input.methodControl) {
    const guard = input.methodControl;
    statements.unshift(
      statement(
        `SELECT scope_key FROM ${table('runtime_plugin_controls')} WHERE scope_key=? AND plugin_key=? AND revision=? AND enabled=1 AND phase='idle'`,
        [guard.scopeKey, guard.key, guard.revision]
      )
    );
  }
  if (input.expected) {
    statements.push(
      statement(
        `UPDATE ${table('connections')} SET status='active', refresh_lease_owner=NULL, refresh_lease_until=NULL, refresh_retry_at=NULL, granted_scopes=?, expires_at=?, external_account_id=?, credential_revision=?, updated_at=?, auth_method=?, display_label=?
      WHERE id=? AND tenant_id=? AND user_id=? AND provider_id=? AND provider_app_id ${appMatch} ? AND status=? AND credential_revision=?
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
          input.expected.status,
          input.expected.revision,
          c.externalAccountId
        ]
      )
    );
  } else {
    statements.push(
      statement(
        `INSERT INTO ${table('connections')} (id,tenant_id,user_id,provider_id,provider_app_id,external_account_id,auth_method,granted_scopes,enabled_operations,status,credential_revision,expires_at,created_at,updated_at,display_label)
      VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?) RETURNING id`,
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
      )
    );
  }
  statements.push(
    statement(
      `INSERT INTO ${table('credential_records')} (tenant_id,scope,record_id,sealed_payload,updated_at)
    VALUES(?,'connection',?,?,?) ON CONFLICT(tenant_id,scope,record_id) DO UPDATE SET sealed_payload=excluded.sealed_payload,updated_at=excluded.updated_at RETURNING record_id`,
      [c.tenantId, c.connectionId, input.credential.sealedPayload, input.now]
    )
  );
  statements.push(
    {
      sql: `DELETE FROM ${table('credential_records')} WHERE tenant_id=? AND scope='connection-attempt' AND record_id=?`,
      params: [c.tenantId, input.attemptId]
    },
    statement(
      `UPDATE ${table('connection_auth_attempts')} SET connection_id=?, lease_owner=NULL, lease_until=NULL
    WHERE id=? AND status='completed' AND (expires_at IS NULL OR expires_at>${liveNow})
    AND ((lease_owner IS NULL AND CAST(? AS TEXT) IS NULL) OR (lease_owner=? AND lease_until>${liveNow})) RETURNING id`,
      [c.connectionId, input.attemptId, input.leaseOwner, input.leaseOwner]
    )
  );
  statements.push(statement(`SELECT * FROM ${table('connections')} WHERE id=?`, [c.connectionId]));
  return statements;
}
