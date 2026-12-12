import { newEntityId } from '@keeco/ids';
import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { hashSessionToken } from './store.js';
import type { DeviceAuthorizationPort } from './device-authorization.js';
import { advanceTrustFloor, effectiveTrustNow } from './trust-clock.js';

/** Durable node identity shared by the Web host and its execution workers. */
export async function serverInstanceId(engine: StorageEngine): Promise<string> {
  await engine.query(
    "INSERT INTO identity_system_instances(id,slot) VALUES(?,'local') ON CONFLICT(slot) DO NOTHING",
    [newEntityId()]
  );
  const result = await engine.query("SELECT id FROM identity_system_instances WHERE slot='local'");
  return String(result.rows[0]!['id']);
}

const PAIRED = `EXISTS (SELECT 1 FROM identity_device_credential_generations g
  WHERE g.device_id=d.id AND g.issued_via LIKE 'pairing:%')`;

/** Account facts for the Web-to-device handoff. No role or management authority is exported. */
export class DeviceAccess {
  constructor(
    private readonly engine: StorageEngine,
    private readonly devices: DeviceAuthorizationPort,
    private readonly now: () => Date = () => new Date()
  ) {}

  instanceId(): Promise<string> {
    return serverInstanceId(this.engine);
  }

  async list(accountId: string): Promise<{ id: string; name: string; revoked: boolean }[]> {
    const { rows } = await this.engine.query(
      `SELECT d.id,COALESCE(d.user_agent,'KeeCo') AS name,
         CASE WHEN d.blocked_at IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM identity_device_credential_generations g
            WHERE g.device_id=d.id AND g.retired_at IS NULL) THEN 1 ELSE 0 END AS revoked
       FROM identity_login_devices d WHERE d.account_id=? AND ${PAIRED}
       ORDER BY d.first_login_at DESC`,
      [accountId]
    );
    return rows.map((row) => ({
      id: String(row['id']),
      name: String(row['name']),
      revoked: Number(row['revoked']) === 1
    }));
  }

  async preview(code: string) {
    const { effective } = await effectiveTrustNow(this.engine, this.now);
    const row = (
      await this.engine.query(
        `SELECT a.id AS account_id,c.display_name,u.tenant_id,i.expires_at
         FROM identity_pairing_invitations i
         JOIN identity_accounts a ON a.id=i.account_id AND a.status='active'
         JOIN identity_account_credentials c ON c.account_id=a.id
         JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active'
         JOIN identity_login_devices d ON d.id=i.issuing_device_id AND d.blocked_at IS NULL
         WHERE i.code_hash=? AND i.purpose='device-connect' AND i.revoked_at IS NULL
         AND i.consumed_at IS NULL AND i.expires_at>? AND i.attempts<i.max_attempts`,
        [hashSessionToken(code), effective]
      )
    ).rows[0];
    if (!row) return null;
    const accountId = String(row['account_id']);
    return {
      instanceId: await this.instanceId(),
      accountId,
      displayName: String(row['display_name']),
      tenantId: String(row['tenant_id']),
      enterprises: await this.enterprises(accountId),
      expiresAt: String(row['expires_at'])
    };
  }

  async invitationState(accountId: string, invitationId: string) {
    const { effective } = await effectiveTrustNow(this.engine, this.now);
    const row = (
      await this.engine.query(
        `SELECT consumed_at,revoked_at,expires_at FROM identity_pairing_invitations
         WHERE id=? AND account_id=? AND purpose='device-connect'`,
        [invitationId, accountId]
      )
    ).rows[0];
    if (!row) return null;
    return {
      state: row['consumed_at']
        ? 'used'
        : row['revoked_at']
          ? 'revoked'
          : String(row['expires_at']) <= effective
            ? 'expired'
            : 'pending'
    };
  }

  async identity(deviceKey: string) {
    const principal = await this.devices.resolveDevicePrincipal({ deviceKey });
    if (!principal) return null;
    return {
      instanceId: await this.instanceId(),
      accountId: principal.accountId,
      deviceId: principal.deviceId,
      enterprises: await this.enterprises(principal.accountId)
    };
  }

  private async enterprises(accountId: string): Promise<{ id: string; name: string }[]> {
    const { rows } = await this.engine.query(
      `SELECT DISTINCT t.id,t.name FROM identity_account_memberships m
       JOIN identity_users u ON u.id=m.user_id AND u.status='active'
       JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active' AND t.kind='organization'
       WHERE m.account_id=? AND m.status='linked' ORDER BY t.name,t.id`,
      [accountId]
    );
    return rows.map((row) => ({ id: String(row['id']), name: String(row['name']) }));
  }

  async revoke(deviceKey: string, pairingCode?: string): Promise<boolean> {
    if (pairingCode)
      return this.engine.transact(async (tx) => {
        const at = await advanceTrustFloor(tx, this.engine, this.now);
        // Writing the invitation first orders this with consume's compare-and-swap:
        // cancellation also wins when the consume reply was lost.
        const invitation = (
          await tx.query(
            `UPDATE identity_pairing_invitations SET revoked_at=COALESCE(revoked_at,?)
             WHERE code_hash=? RETURNING account_id,consumed_device_id`,
            [at, hashSessionToken(pairingCode)]
          )
        ).rows[0];
        if (!invitation) return false;
        const accountId = String(invitation['account_id']);
        const deviceId = invitation['consumed_device_id'];
        if (deviceId !== null && deviceId !== undefined)
          await this.block(tx, accountId, String(deviceId), at);
        await tx.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
           VALUES('',NULL,'account',?,'account.device.cancel_handoff','account',?,'{}',?)`,
          [accountId, accountId, at]
        );
        return true;
      });
    const principal = await this.devices.resolveDevicePrincipal({ deviceKey });
    if (!principal) return false;
    return this.revokeOwned(principal.accountId, principal.deviceId);
  }

  async revokeOwned(accountId: string, deviceId: string): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      const at = await advanceTrustFloor(tx, this.engine, this.now);
      const own = await tx.query(
        `UPDATE identity_login_devices SET blocked_at=COALESCE(blocked_at,?)
         WHERE id=? AND account_id=? AND NOT is_primary
         AND EXISTS (SELECT 1 FROM identity_device_credential_generations g
           WHERE g.device_id=identity_login_devices.id AND g.issued_via LIKE 'pairing:%')`,
        [at, deviceId, accountId]
      );
      if (own.changes === 0) return false;
      await this.block(tx, accountId, deviceId, at);
      await tx.query(
        `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
         VALUES('',NULL,'account',?,'account.device.self_revoke','login_device',?,'{}',?)`,
        [accountId, deviceId, at]
      );
      return true;
    });
  }

  /** Blocking a device ends its sessions and every credential generation at once. */
  private async block(
    tx: StorageTransaction,
    accountId: string,
    deviceId: string,
    at: string
  ): Promise<void> {
    await tx.query(
      'UPDATE identity_login_devices SET blocked_at=COALESCE(blocked_at,?) WHERE id=? AND account_id=?',
      [at, deviceId, accountId]
    );
    await tx.query(
      'UPDATE identity_account_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE device_id=?',
      [at, deviceId]
    );
    await tx.query(
      'UPDATE identity_device_credential_generations SET retired_at=COALESCE(retired_at,?) WHERE device_id=?',
      [at, deviceId]
    );
  }
}
