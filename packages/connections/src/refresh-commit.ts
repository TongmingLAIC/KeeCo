import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { EngineValue, StorageTransaction } from '@keeco/storage/driver';
import { exactlyOne, held, liveNow, publishCredential } from './commit-guards.js';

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

/**
 * Publishes a refreshed credential under the refresh lease. The lease is
 * read again when it is released, because the writes before may have waited.
 */
export async function commitRefresh(
  tx: StorageTransaction,
  input: RefreshCommit
): Promise<Record<string, EngineValue>> {
  if (
    !input.owner ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 1 ||
    input.credential.tenantId !== input.tenantId ||
    input.credential.key !== credentialKey('connection', input.connectionId) ||
    !input.credential.sealedPayload
  )
    throw new Error('invalid_refresh_commit');
  if (input.app)
    await held(
      tx,
      `SELECT id FROM connection_provider_apps
        WHERE id=? AND client_id=? AND provider_id=? AND status='active'`,
      [input.app.id, input.app.clientId, input.app.providerId]
    );
  const now = liveNow();
  await exactlyOne(
    tx,
    `UPDATE connections SET credential_revision=credential_revision+1,
      granted_scopes=?, expires_at=?, updated_at=?
      WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
      AND refresh_lease_owner=? AND refresh_lease_until>?
      AND (provider_app_id=? OR (provider_app_id IS NULL AND CAST(? AS TEXT) IS NULL)) RETURNING id`,
    [
      JSON.stringify(input.grantedScopes),
      input.expiresAt,
      now,
      input.connectionId,
      input.tenantId,
      input.expectedRevision,
      input.owner,
      now,
      input.app?.id ?? null,
      input.app?.id ?? null
    ]
  );
  await publishCredential(
    tx,
    {
      tenantId: input.tenantId,
      scope: 'connection',
      id: input.connectionId,
      sealedPayload: input.credential.sealedPayload
    },
    now
  );
  return exactlyOne(
    tx,
    `UPDATE connections SET refresh_lease_owner=NULL,refresh_lease_until=NULL,refresh_retry_at=NULL
      WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
      AND refresh_lease_owner=? AND refresh_lease_until>? RETURNING *`,
    [input.connectionId, input.tenantId, input.expectedRevision + 1, input.owner, liveNow()]
  );
}
