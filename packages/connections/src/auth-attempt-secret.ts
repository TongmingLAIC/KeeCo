import { credentialKey, type PreparedCredentialRecord } from '@keeco/credentials';
import type { StorageTransaction } from '@keeco/storage/driver';
import type { AuthMethodControlSnapshot } from './auth-commit.js';
import {
  attemptLease,
  exactlyOne,
  holdMethodControl,
  liveNow,
  publishCredential,
  requireAttemptControl
} from './commit-guards.js';

export interface AuthAttemptSecretCommit {
  readonly attemptId: string;
  readonly tenantId: string;
  readonly methodId: string;
  readonly leaseOwner: string | null;
  readonly expectedRevision: number;
  readonly methodControl: AuthMethodControlSnapshot | null;
  readonly credential: PreparedCredentialRecord;
}

/** The attempt's lifecycle and its prepared secret commit together, under the method's control. */
export async function commitAttemptSecret(
  tx: StorageTransaction,
  input: AuthAttemptSecretCommit
): Promise<void> {
  if (
    input.credential.tenantId !== input.tenantId ||
    input.credential.key !== credentialKey('connection-attempt', input.attemptId) ||
    !input.credential.sealedPayload ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision === Number.MAX_SAFE_INTEGER
  )
    throw new Error('invalid_attempt_secret_commit');
  if (input.methodControl) await holdMethodControl(tx, input.methodControl);
  const now = liveNow();
  const admitted = attemptLease(input.leaseOwner, now);
  const attempt = await exactlyOne(
    tx,
    `UPDATE connection_auth_attempts SET secret_revision=secret_revision+1
      WHERE id=? AND tenant_id=? AND auth_method=? AND status='pending' AND secret_revision=?
      AND ${admitted.sql} RETURNING method_control`,
    [input.attemptId, input.tenantId, input.methodId, input.expectedRevision, ...admitted.params]
  );
  requireAttemptControl(attempt['method_control'], input.methodControl);
  await publishCredential(
    tx,
    {
      tenantId: input.tenantId,
      scope: 'connection-attempt',
      id: input.attemptId,
      sealedPayload: input.credential.sealedPayload
    },
    now
  );
  // The upsert may have waited on another writer: admission time is not commit time.
  const committed = attemptLease(input.leaseOwner, liveNow());
  await exactlyOne(
    tx,
    `UPDATE connection_auth_attempts SET secret_revision=secret_revision
      WHERE id=? AND tenant_id=? AND status='pending' AND secret_revision=?
      AND ${committed.sql} RETURNING id`,
    [input.attemptId, input.tenantId, input.expectedRevision + 1, ...committed.params]
  );
}
