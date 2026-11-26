import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { SqliteDriverStatement } from '@keeco/storage/driver';
import type { AuthMethodControlSnapshot } from './auth-commit.js';

export interface AuthAttemptSecretCommit {
  readonly attemptId: string;
  readonly tenantId: string;
  readonly methodId: string;
  readonly leaseOwner: string | null;
  readonly expectedRevision: number;
  readonly methodControl: AuthMethodControlSnapshot | null;
  readonly credential: PreparedCredentialRecord;
}

/** Attempt lifecycle and prepared secret share the same transaction as their control fence. */
export function authAttemptSecretStatements(
  input: AuthAttemptSecretCommit,
  table: (name: string) => string,
  clock: 'sqlite' | 'postgres'
): SqliteDriverStatement[] {
  if (
    input.credential.tenantId !== input.tenantId ||
    input.credential.key !== credentialKey('connection-attempt', input.attemptId) ||
    !input.credential.sealedPayload ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision === Number.MAX_SAFE_INTEGER
  )
    throw new Error('invalid_attempt_secret_commit');
  const statements: SqliteDriverStatement[] = [];
  const control = input.methodControl;
  if (control)
    statements.push({
      sql: `SELECT scope_key FROM ${table('runtime_plugin_controls')} WHERE scope_key=? AND plugin_key=? AND revision=? AND enabled=1 AND phase='idle'`,
      params: [control.scopeKey, control.key, control.revision],
      expectRows: 1
    });
  const now = clock === 'postgres' ? 'clock_timestamp()' : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  statements.push(
    {
      sql: `UPDATE ${table('connection_auth_attempts')} SET secret_revision=secret_revision+1
      WHERE id=? AND tenant_id=? AND auth_method=? AND status='pending' AND secret_revision=?
      AND (expires_at IS NULL OR expires_at>${now})
      AND ((lease_owner IS NULL AND CAST(? AS TEXT) IS NULL) OR (lease_owner=? AND lease_until>${now}))
      AND (method_control IS NULL OR (method_control ->> 'scopeKey'=? AND method_control ->> 'key'=? AND CAST(method_control ->> 'revision' AS BIGINT)=CAST(? AS BIGINT))) RETURNING id`,
      params: [
        input.attemptId,
        input.tenantId,
        input.methodId,
        input.expectedRevision,
        input.leaseOwner,
        input.leaseOwner,
        control?.scopeKey ?? null,
        control?.key ?? null,
        control?.revision ?? null
      ],
      expectRows: 1
    },
    {
      sql: `INSERT INTO ${table('credential_records')} (tenant_id,scope,record_id,sealed_payload,updated_at)
      VALUES (?,'connection-attempt',?,?,?) ON CONFLICT(tenant_id,scope,record_id)
      DO UPDATE SET sealed_payload=excluded.sealed_payload, updated_at=excluded.updated_at RETURNING record_id`,
      params: [
        input.tenantId,
        input.attemptId,
        input.credential.sealedPayload,
        new Date().toISOString()
      ],
      expectRows: 1
    }
  );
  // The ciphertext UPSERT can wait on another transaction; admission time is not commit time.
  statements.push({
    sql: `UPDATE ${table('connection_auth_attempts')} SET secret_revision=secret_revision
      WHERE id=? AND tenant_id=? AND status='pending' AND secret_revision=?
      AND (expires_at IS NULL OR expires_at>${now})
      AND ((lease_owner IS NULL AND CAST(? AS TEXT) IS NULL) OR (lease_owner=? AND lease_until>${now})) RETURNING id`,
    params: [
      input.attemptId,
      input.tenantId,
      input.expectedRevision + 1,
      input.leaseOwner,
      input.leaseOwner
    ],
    expectRows: 1
  });
  return statements;
}
