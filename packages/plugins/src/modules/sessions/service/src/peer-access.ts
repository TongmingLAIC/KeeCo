import {
  StorageEngineError,
  type GuardStatement,
  type StorageTransaction
} from '@keeco/storage/driver';

export interface SessionPeerBinding {
  pairingId: string;
  grantId: string;
  revision: number;
  deviceId: string;
  sessionId: string;
}

/**
 * Decides inside the committing transaction whether a peer device may still
 * take `action` on the bound session. It holds what it read until the commit,
 * so a revocation either waits for the write or the write sees it.
 */
export type PeerAccessGuard = (
  tx: StorageTransaction,
  binding: SessionPeerBinding,
  action: string
) => Promise<boolean>;

const expectationFailed = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

const listed = (value: unknown, entry: string) => Array.isArray(value) && value.includes(entry);

/** The rows a peer device's access rests on, held exactly as read, and when it lapses. */
export interface PeerAccessHold {
  readonly guards: GuardStatement[];
  /** Null when only a revocation ends the access. */
  readonly expiresAt: string | null;
}

/**
 * The desktop's peer pairings and grants (`identity_peer_*`): the guards
 * under which a peer device may take `action` on the bound session, read
 * through `on`; null when it may not now. A grant changes only by being
 * revoked, which also advances its revision.
 */
export async function peerAccessHold(
  on: Pick<StorageTransaction, 'query' | 'now'>,
  binding: SessionPeerBinding,
  action: string
): Promise<PeerAccessHold | null> {
  if (binding.grantId === binding.pairingId)
    // The paired device's own access to the owner's sessions has revision 1.
    return binding.revision === 1
      ? {
          guards: [
            {
              sql: `SELECT id FROM identity_peer_pairings WHERE id=? AND peer_device_id=? AND state='paired'
                AND acknowledged=? AND revocation_pending=? AND use_owner_sessions=?`,
              params: [binding.pairingId, binding.deviceId, 1, 0, 1],
              expectRows: 1
            }
          ],
          expiresAt: null
        }
      : null;
  const grant = `FROM identity_peer_grants WHERE id=? AND revision=? AND pairing_id=?
    AND revoked_at IS NULL AND action='session.access'`;
  const params = [binding.grantId, binding.revision, binding.pairingId];
  const row = (await on.query(`SELECT scope_json, expires_at ${grant}`, params)).rows[0];
  if (!row || !(Date.parse(String(row['expires_at'])) > Date.parse(await on.now()))) return null;
  const scope = JSON.parse(String(row['scope_json'] ?? 'null')) as {
    session?: { sessionIds?: unknown; actions?: unknown };
  } | null;
  if (
    !listed(scope?.session?.sessionIds, binding.sessionId) ||
    !listed(scope?.session?.actions, action)
  )
    return null;
  return {
    guards: [
      {
        sql: `SELECT id FROM identity_peer_pairings WHERE id=? AND peer_device_id=? AND state='paired'`,
        params: [binding.pairingId, binding.deviceId],
        expectRows: 1
      },
      {
        sql: `SELECT id ${grant} AND scope_json=? AND expires_at=?`,
        params: [...params, row['scope_json']!, row['expires_at']!],
        expectRows: 1
      }
    ],
    expiresAt: String(row['expires_at'])
  };
}

/** `peerAccessHold` decided and held inside `tx`. */
export const peerAccessGuard: PeerAccessGuard = async (tx, binding, action) => {
  const hold = await peerAccessHold(tx, binding, action);
  if (!hold) return false;
  try {
    await tx.guard(hold.guards);
    return true;
  } catch (error) {
    if (expectationFailed(error)) return false;
    throw error;
  }
};

/** A stored binding, or null for anything that is not one. */
export function parsePeerBinding(value: unknown): SessionPeerBinding | null {
  const binding = (typeof value === 'string' ? JSON.parse(value) : value) as Record<
    string,
    unknown
  > | null;
  return binding !== null &&
    typeof binding === 'object' &&
    typeof binding['pairingId'] === 'string' &&
    typeof binding['grantId'] === 'string' &&
    typeof binding['revision'] === 'number' &&
    typeof binding['deviceId'] === 'string' &&
    typeof binding['sessionId'] === 'string'
    ? (binding as unknown as SessionPeerBinding)
    : null;
}
