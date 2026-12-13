import type { LocalOwnerExecutionProof } from '@keeco/contracts';
import { describeLoginDevice, type ResourceAuthentication } from '@keeco/identity';
import type { SessionPeerBinding, SessionSenderDeviceLookup } from '@keeco/plugins/sessions';
import type { StorageEngine } from '@keeco/storage/driver';

interface SenderEvidence {
  peerAccess?: SessionPeerBinding;
  localOwnerAuthentication?: LocalOwnerExecutionProof;
  accountAuthentication?: ResourceAuthentication;
}

export function localSessionSenderDevice(db: StorageEngine): SessionSenderDeviceLookup {
  return async ({ tenantId, userId }, raw) => {
    const evidence = raw as SenderEvidence | null;
    const local = evidence?.localOwnerAuthentication;
    const peer = evidence?.peerAccess;
    // A peer invocation also carries the owner's execution authority. Only the peer sent it.
    if (peer) {
      if (!peer.pairingId || !peer.deviceId) return;
      const row = (
        await db.query(
          `SELECT p.label FROM identity_peer_pairings p
         JOIN identity_peer_devices d ON d.id=p.local_device_id
         JOIN host_owners h ON h.owner_id=d.owner_id
         WHERE p.id=? AND p.peer_device_id=? AND h.tenant_id=? AND h.owner_user_id=?`,
          [peer.pairingId, peer.deviceId, tenantId, userId]
        )
      ).rows[0];
      if (row?.label) return { id: peer.deviceId, label: String(row.label) };
      return;
    }
    if (local?.kind !== 'local-owner' || !local.ownerId || !local.deviceId) return;
    const row = (
      await db.query(
        `SELECT device_name FROM host_owners
       WHERE owner_id=? AND device_id=? AND tenant_id=? AND owner_user_id=?`,
        [local.ownerId, local.deviceId, tenantId, userId]
      )
    ).rows[0];
    if (row?.device_name) return { id: local.deviceId, label: String(row.device_name) };
  };
}

export function accountSessionSenderDevice(
  db: StorageEngine,
  currentRequest = false
): SessionSenderDeviceLookup {
  return async (_actor, raw) => {
    const evidence = raw as SenderEvidence | null;
    const proof = evidence?.accountAuthentication;
    if (!proof?.accountId) return;
    if (
      proof.kind === 'device-resource' &&
      proof.deviceId &&
      evidence?.peerAccess?.deviceId === proof.deviceId
    ) {
      const row = (
        await db.query(
          `SELECT d.user_agent, r.device_name FROM identity_login_devices d
         JOIN identity_pairing_invitations i ON i.consumed_device_id=d.id AND i.account_id=d.account_id
         LEFT JOIN identity_device_authorization_requests r ON r.invitation_id=i.id AND r.approved_account_id=d.account_id
         WHERE d.id=? AND d.account_id=? AND i.id=?`,
          [proof.deviceId, proof.accountId, evidence.peerAccess.pairingId]
        )
      ).rows[0];
      if (!row) return;
      if (row.device_name) return { id: proof.deviceId, label: String(row.device_name) };
      if (row.user_agent) {
        const client = String(row.user_agent).trim();
        const device = describeLoginDevice(client);
        const label = device.kind === 'unknown' && client.length <= 80 ? client : device.name;
        if (label) return { id: proof.deviceId, label };
      }
      return;
    }
    // An account session can later recognize another device. Only snapshot its current binding.
    if (
      !currentRequest ||
      proof.kind !== 'account-session' ||
      !proof.sessionId ||
      evidence?.peerAccess
    )
      return;
    const row = (
      await db.query(
        `SELECT d.id,d.user_agent FROM identity_account_sessions s
       JOIN identity_login_devices d ON d.id=s.device_id AND d.account_id=s.account_id
       WHERE s.id=? AND s.account_id=? AND d.key_hash IS NOT NULL AND d.blocked_at IS NULL`,
        [proof.sessionId, proof.accountId]
      )
    ).rows[0];
    if (row?.user_agent)
      return { id: String(row.id), label: describeLoginDevice(String(row.user_agent)).name };
  };
}
