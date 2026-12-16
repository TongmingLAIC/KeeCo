import type { Pool, PoolClient } from 'pg';
import { hashSessionToken } from './store.js';

// Neutral declarations (mobile shared-portability slice): the error class,
// the metadata/view shapes and describeLoginDevice live in
// login-device-contract.ts so the SQLite account authority can import them
// without a Node/PG closure. Re-exported here — the SAME objects — so every
// existing import path and instanceof check keeps its identity.
export {
  LoginDeviceError,
  describeLoginDevice,
  type LoginDeviceMetadata,
  type LoginDeviceView
} from './login-device-contract.js';
import {
  LoginDeviceError,
  describeLoginDevice,
  type LoginDeviceMetadata,
  type LoginDeviceView
} from './login-device-contract.js';

async function recognizePrimary(client: PoolClient, accountId: string, deviceId: string) {
  const placeholders = await client.query(
    'UPDATE identity_login_devices SET is_primary=false WHERE account_id=$1 AND is_primary AND key_hash IS NULL RETURNING id',
    [accountId]
  );
  if (placeholders.rowCount)
    await client.query('UPDATE identity_login_devices SET is_primary=true WHERE id=$1', [deviceId]);
}

/**
 * Facts of the device row a change() touched, read inside the same
 * transaction: composition uses them to close the paired-node command path
 * when a device is blocked (deviceKey === claims.deviceId ⇒ key_hash is the
 * match). deviceKeyHash is null for historical placeholder rows — those can
 * never be paired, so there is nothing to link.
 */
export interface LoginDeviceChangeResult {
  accountId: string;
  deviceKeyHash: string | null;
}

interface DeviceSession {
  account_id: string;
  device_id: string;
  id: string;
  kind: 'account';
}
/** All authority comes from the session, never a request's account/tenant ID. */
export class LoginDeviceService {
  constructor(private readonly pool: Pool) {}
  async session(token: string, db: Pool | PoolClient = this.pool): Promise<DeviceSession | null> {
    const result = await db.query<DeviceSession>(
      `SELECT s.account_id,s.device_id,s.id,'account' AS kind FROM identity_account_sessions s
      JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version
      JOIN identity_accounts a ON a.id=s.account_id AND a.status='active' AND a.authentication_mode='account'
      JOIN identity_login_devices d ON d.id=s.device_id AND d.account_id=a.id AND d.blocked_at IS NULL
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
`,
      [hashSessionToken(token)]
    );
    return result.rows[0] ?? null;
  }
  /** Historical sessions are not hardware identities. Claim only the session
   * actually presented by this browser; never merge by IP or user agent. */
  async recognize(token: string, metadata: LoginDeviceMetadata): Promise<boolean> {
    if (!metadata.deviceKey) return false;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const initial = await this.session(token, client);
      if (!initial) {
        await client.query('ROLLBACK');
        return false;
      }
      // Only migrating a historical device or primary placeholder needs an
      // account write lock. Normal requests can overlap a guarded device read.
      const claim = await client.query(
        `SELECT id FROM identity_accounts WHERE id=$1 AND EXISTS (
           SELECT 1 FROM identity_login_devices
           WHERE account_id=$1 AND key_hash IS NULL AND (id=$2 OR is_primary)
         ) FOR UPDATE`,
        [initial.account_id, initial.device_id]
      );
      if (!claim.rowCount) {
        await client.query('ROLLBACK');
        return false;
      }
      const source = await this.session(token, client);
      if (!source) {
        await client.query('ROLLBACK');
        return false;
      }
      const old = (
        await client.query<{ key_hash: string | null }>(
          'SELECT key_hash FROM identity_login_devices WHERE id=$1',
          [source.device_id]
        )
      ).rows[0]!;
      if (old.key_hash !== null) {
        await recognizePrimary(client, source.account_id, source.device_id);
        await client.query('COMMIT');
        return false;
      }
      const keyHash = hashSessionToken(metadata.deviceKey);
      const known = (
        await client.query<{ id: string; blocked_at: Date | null }>(
          'SELECT id,blocked_at FROM identity_login_devices WHERE account_id=$1 AND key_hash=$2',
          [source.account_id, keyHash]
        )
      ).rows[0];
      if (known?.blocked_at) throw new LoginDeviceError('DEVICE_BLOCKED');
      const target = known?.id ?? source.device_id;
      if (known) {
        const table = 'identity_account_sessions';
        await client.query(`UPDATE ${table} SET device_id=$2 WHERE id=$1`, [source.id, target]);
        await client.query(
          'UPDATE identity_device_connections SET device_id=$2 WHERE device_id=$1',
          [source.device_id, target]
        );
      } else {
        await client.query(
          'UPDATE identity_login_devices SET key_hash=$2,user_agent=$3 WHERE id=$1',
          [target, keyHash, metadata.userAgent?.slice(0, 1024) ?? null]
        );
      }
      // Replace the automatically chosen historical placeholder, preserving an
      // already recognized primary device and all original session records.
      const primary = (
        await client.query<{ id: string; key_hash: string | null }>(
          'SELECT id,key_hash FROM identity_login_devices WHERE account_id=$1 AND is_primary',
          [source.account_id]
        )
      ).rows[0];
      if (primary?.key_hash === null) {
        await client.query('UPDATE identity_login_devices SET is_primary=false WHERE id=$1', [
          primary.id
        ]);
        await client.query('UPDATE identity_login_devices SET is_primary=true WHERE id=$1', [
          target
        ]);
      }
      await client.query(
        'UPDATE identity_login_devices SET last_ip=$2,last_seen_at=now() WHERE id=$1',
        [target, metadata.ip]
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async legacySessions(token: string): Promise<number> {
    const source = await this.session(token);
    if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
    const result = await this.pool.query<{ count: string }>(
      `SELECT count(*) FROM (
      SELECT s.id FROM identity_account_sessions s JOIN identity_login_devices d ON d.id=s.device_id
      JOIN identity_accounts a ON a.id=d.account_id AND a.authentication_mode='account'
      JOIN identity_account_credentials c ON c.account_id=a.id AND c.version=s.credential_version
      WHERE d.account_id=$1 AND d.key_hash IS NULL AND s.revoked_at IS NULL AND s.expires_at>now()

    ) historical`,
      [source.account_id]
    );
    return Number(result.rows[0]!.count);
  }
  async revokeLegacy(token: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const initial = await this.session(token, client);
      if (!initial) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      await client.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        initial.account_id
      ]);
      const source = await this.session(token, client);
      if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      for (const table of ['identity_account_sessions'])
        await client.query(
          `UPDATE ${table} s SET revoked_at=now() FROM identity_login_devices d WHERE d.id=s.device_id AND d.account_id=$1 AND d.key_hash IS NULL AND s.revoked_at IS NULL AND s.id<>$2`,
          [source.account_id, source.id]
        );
      await client.query(
        `DELETE FROM identity_device_connections c USING identity_login_devices d WHERE d.id=c.device_id AND d.account_id=$1 AND d.key_hash IS NULL AND d.id<>$2`,
        [source.account_id, source.device_id]
      );
      await client.query(
        `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('',NULL,'account',$1,'account.device.revoke_legacy','account',$1,'{}',now())`,
        [source.account_id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async touch(token: string, ip: string | null): Promise<void> {
    const source = await this.session(token);
    if (source)
      await this.pool.query(
        `UPDATE identity_login_devices SET last_seen_at=now(),last_ip=$2 WHERE id=$1 AND (last_seen_at<now()-interval '1 minute' OR last_ip IS DISTINCT FROM $2)`,
        [source.device_id, ip]
      );
  }
  async list(token: string): Promise<LoginDeviceView[]> {
    const source = await this.session(token);
    if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
    const rows = await this.pool.query<{
      id: string;
      user_agent: string | null;
      first_ip: string | null;
      last_ip: string | null;
      first_login_at: Date;
      last_login_at: Date;
      last_seen_at: Date;
      is_primary: boolean;
      blocked_at: Date | null;
      online: boolean;
    }>(
      `SELECT d.*, (d.blocked_at IS NULL AND EXISTS(SELECT 1 FROM identity_device_connections c WHERE c.device_id=d.id AND c.expires_at>now())) AS online
      FROM identity_login_devices d WHERE account_id=$1 AND key_hash IS NOT NULL ORDER BY is_primary DESC,blocked_at NULLS FIRST,last_seen_at DESC,id`,
      [source.account_id]
    );
    return rows.rows.map((d) => ({
      id: d.id,
      ...describeLoginDevice(d.user_agent),
      firstIp: d.first_ip,
      lastIp: d.last_ip,
      firstLoginAt: d.first_login_at.toISOString(),
      lastLoginAt: d.last_login_at.toISOString(),
      lastSeenAt: d.last_seen_at.toISOString(),
      primary: d.is_primary,
      blocked: !!d.blocked_at,
      current: d.id === source.device_id,
      online: d.online
    }));
  }
  async change(
    token: string,
    deviceId: string,
    action: 'primary' | 'block' | 'allow'
  ): Promise<LoginDeviceChangeResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const initial = await this.session(token, client);
      if (!initial) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      await client.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        initial.account_id
      ]);
      const source = await this.session(token, client);
      if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      const target = (
        await client.query<{
          is_primary: boolean;
          blocked_at: Date | null;
          key_hash: string | null;
        }>(
          'SELECT is_primary,blocked_at,key_hash FROM identity_login_devices WHERE id=$1 AND account_id=$2',
          [deviceId, source.account_id]
        )
      ).rows[0];
      if (!target) throw new LoginDeviceError('DEVICE_NOT_FOUND', 404);
      if (action === 'primary') {
        if (target.blocked_at) throw new LoginDeviceError('DEVICE_BLOCKED');
        await client.query(
          'UPDATE identity_login_devices SET is_primary=false WHERE account_id=$1 AND is_primary',
          [source.account_id]
        );
        await client.query('UPDATE identity_login_devices SET is_primary=true WHERE id=$1', [
          deviceId
        ]);
      } else if (action === 'block') {
        if (target.is_primary) throw new LoginDeviceError('PRIMARY_DEVICE_REQUIRED', 409);
        await client.query(
          'UPDATE identity_login_devices SET blocked_at=COALESCE(blocked_at,now()) WHERE id=$1',
          [deviceId]
        );
        await client.query(
          'UPDATE identity_sessions SET revoked_at=now() WHERE device_id=$1 AND revoked_at IS NULL',
          [deviceId]
        );
        await client.query(
          'UPDATE identity_account_sessions SET revoked_at=now() WHERE device_id=$1 AND revoked_at IS NULL',
          [deviceId]
        );
        await client.query('DELETE FROM identity_device_connections WHERE device_id=$1', [
          deviceId
        ]);
      } else {
        await client.query('UPDATE identity_login_devices SET blocked_at=NULL WHERE id=$1', [
          deviceId
        ]);
      }
      await client.query(
        `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES('',NULL,'account',$1,$2,'login_device',$3,'{}',now())`,
        [source.account_id, `account.device.${action}`, deviceId]
      );
      await client.query('COMMIT');
      return { accountId: source.account_id, deviceKeyHash: target.key_hash };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  async lease(token: string, connectionId: string): Promise<boolean> {
    const source = await this.session(token);
    if (!source) return false;
    await this.pool.query(
      `INSERT INTO identity_device_connections(id,device_id,expires_at) VALUES($1,$2,now()+interval '45 seconds')
      ON CONFLICT(id) DO UPDATE SET expires_at=EXCLUDED.expires_at`,
      [connectionId, source.device_id]
    );
    await this.pool.query(
      `UPDATE identity_login_devices SET last_seen_at=now() WHERE id=$1 AND last_seen_at<now()-interval '15 seconds'`,
      [source.device_id]
    );
    return true;
  }
  async release(connectionId: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM identity_device_connections WHERE id=$1 OR expires_at<now()',
      [connectionId]
    );
  }
}
