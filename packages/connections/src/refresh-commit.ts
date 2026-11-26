import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { SqliteDriverStatement } from '@keeco/storage/driver';

export interface RefreshCommit {
  readonly connectionId: string;
  readonly tenantId: string;
  readonly owner: string;
  readonly expectedRevision: number;
  readonly credential: PreparedCredentialRecord;
  readonly app?: {
    readonly id: string;
    readonly clientId: string;
    readonly providerId: string;
  } | null;
  readonly grantedScopes: readonly string[];
  readonly expiresAt: string | null;
}

export function refreshCommitStatements(
  input: RefreshCommit,
  table: (name: string) => string,
  clock: 'sqlite' | 'postgres'
): SqliteDriverStatement[] {
  if (
    !input.owner ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 1 ||
    input.credential.tenantId !== input.tenantId ||
    input.credential.key !== credentialKey('connection', input.connectionId) ||
    !input.credential.sealedPayload
  )
    throw new Error('invalid_refresh_commit');
  const now = clock === 'postgres' ? 'clock_timestamp()' : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const appGuard: SqliteDriverStatement[] = input.app
    ? [
        {
          sql: `SELECT id FROM ${table('connection_provider_apps')} WHERE id=? AND client_id=? AND provider_id=? AND status='active'`,
          params: [input.app.id, input.app.clientId, input.app.providerId],
          expectRows: 1
        }
      ]
    : [];
  return [
    ...appGuard,
    {
      sql: `UPDATE ${table('connections')} SET credential_revision=credential_revision+1,
      granted_scopes=?, expires_at=?, updated_at=${now}
      WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
      AND refresh_lease_owner=? AND refresh_lease_until>${now}
      AND (provider_app_id=? OR (provider_app_id IS NULL AND CAST(? AS TEXT) IS NULL)) RETURNING id`,
      params: [
        JSON.stringify(input.grantedScopes),
        input.expiresAt,
        input.connectionId,
        input.tenantId,
        input.expectedRevision,
        input.owner,
        input.app?.id ?? null,
        input.app?.id ?? null
      ],
      expectRows: 1
    },
    {
      sql: `INSERT INTO ${table('credential_records')} (tenant_id,scope,record_id,sealed_payload,updated_at)
      VALUES(?,'connection',?,?,${now}) ON CONFLICT(tenant_id,scope,record_id)
      DO UPDATE SET sealed_payload=excluded.sealed_payload,updated_at=excluded.updated_at RETURNING record_id`,
      params: [input.tenantId, input.connectionId, input.credential.sealedPayload],
      expectRows: 1
    },
    {
      sql: `UPDATE ${table('connections')} SET refresh_lease_owner=NULL,refresh_lease_until=NULL,refresh_retry_at=NULL
      WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
      AND refresh_lease_owner=? AND refresh_lease_until>${now} RETURNING *`,
      params: [input.connectionId, input.tenantId, input.expectedRevision + 1, input.owner],
      expectRows: 1
    }
  ];
}
