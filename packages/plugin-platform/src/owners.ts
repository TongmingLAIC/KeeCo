import { StorageEngineError, type EngineValue, type StorageEngine } from '@keeco/storage/driver';

export interface PluginOwnerClaim {
  readonly installationId: string;
  readonly ownerId: string;
  readonly fence: number;
  readonly leaseExpiresAt: Date;
}

export interface PluginOwnerStatus {
  readonly preparing: number;
  readonly active: number;
  readonly releaseFailed: number;
  readonly released: number;
  readonly expired: number;
  readonly legacyUnconfirmed: boolean;
}

export interface PluginOwnerStore {
  claim(
    tenantId: string,
    installationId: string,
    ownerId: string,
    now: Date,
    ttlMs: number
  ): Promise<PluginOwnerClaim>;
  ready(claim: PluginOwnerClaim, now: Date): Promise<boolean>;
  renew(claim: PluginOwnerClaim, now: Date, ttlMs: number): Promise<boolean>;
  released(claim: PluginOwnerClaim, now: Date): Promise<boolean>;
  failed(claim: PluginOwnerClaim): Promise<boolean>;
  outstanding(installationId: string): Promise<number>;
  status(tenantId: string, installationId: string, now: Date): Promise<PluginOwnerStatus>;
  releaseTargets(ownerId: string): Promise<PluginOwnerClaim[]>;
  finalizeReady(limit: number, now: Date): Promise<number>;
}

const claimOf = (row: Record<string, EngineValue>): PluginOwnerClaim => ({
  installationId: String(row['installation_id']),
  ownerId: String(row['owner_id']),
  fence: Number(row['fence']),
  leaseExpiresAt: new Date(String(row['lease_expires_at']))
});

function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 300_000)
    throw new Error('Plugin owner lease TTL is invalid');
}

const unmet = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/** The database owns the fencing generation; expiry never implies release. */
export class SqlPluginOwnerStore implements PluginOwnerStore {
  constructor(private readonly engine: StorageEngine) {}

  async claim(
    tenantId: string,
    installationId: string,
    ownerId: string,
    now: Date,
    ttlMs: number
  ): Promise<PluginOwnerClaim> {
    assertTtl(ttlMs);
    if (!ownerId.trim()) throw new Error('Plugin owner ID is required');
    return this.engine.transact(async (tx) => {
      // Holding the enabled installation keeps a release from finalizing
      // until this claim is visible to it.
      await tx
        .guard([
          {
            sql: `SELECT id FROM plugin_installations
              WHERE tenant_id = ? AND id = ? AND desired_state = 'enabled'
                AND observed_state IN ('activating', 'active')`,
            params: [tenantId, installationId],
            expectRows: 1
          }
        ])
        .catch((error: unknown) => {
          throw unmet(error) ? new Error('Plugin installation is not enabled') : error;
        });
      const row = (
        await tx.query(
          `INSERT INTO plugin_installation_owners
             (installation_id, owner_id, fence, state, lease_expires_at, acquired_at)
           VALUES (?, ?, 1, 'preparing', ?, ?)
           ON CONFLICT (installation_id, owner_id) DO UPDATE
             SET fence = plugin_installation_owners.fence + 1,
                 state = 'preparing', lease_expires_at = excluded.lease_expires_at,
                 acquired_at = excluded.acquired_at, released_at = NULL
           WHERE plugin_installation_owners.state = 'released'
           RETURNING installation_id, owner_id, fence, lease_expires_at`,
          [
            installationId,
            ownerId,
            new Date(now.getTime() + ttlMs).toISOString(),
            now.toISOString()
          ]
        )
      ).rows[0];
      if (!row) throw new Error('Plugin owner still holds resources');
      return claimOf(row);
    });
  }

  async ready(claim: PluginOwnerClaim, now: Date): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      try {
        await tx.guard([
          {
            sql: `SELECT id FROM plugin_installations WHERE id = ?
              AND desired_state = 'enabled' AND observed_state = 'active'`,
            params: [claim.installationId],
            expectRows: 1
          }
        ]);
      } catch (error) {
        if (unmet(error)) return false;
        throw error;
      }
      const updated = await tx.query(
        `UPDATE plugin_installation_owners SET state = 'active'
          WHERE installation_id = ? AND owner_id = ? AND fence = ?
            AND state = 'preparing' AND lease_expires_at > ?`,
        [claim.installationId, claim.ownerId, claim.fence, now.toISOString()]
      );
      return updated.changes === 1;
    });
  }

  async renew(claim: PluginOwnerClaim, now: Date, ttlMs: number): Promise<boolean> {
    assertTtl(ttlMs);
    const result = await this.engine.query(
      `UPDATE plugin_installation_owners SET lease_expires_at = ?
        WHERE installation_id = ? AND owner_id = ? AND fence = ?
          AND state IN ('preparing', 'active', 'release_failed')`,
      [
        new Date(now.getTime() + ttlMs).toISOString(),
        claim.installationId,
        claim.ownerId,
        claim.fence
      ]
    );
    return result.changes === 1;
  }

  async released(claim: PluginOwnerClaim, now: Date): Promise<boolean> {
    const result = await this.engine.query(
      `UPDATE plugin_installation_owners SET state = 'released', released_at = ?
        WHERE installation_id = ? AND owner_id = ? AND fence = ?
          AND state IN ('preparing', 'active', 'release_failed')`,
      [now.toISOString(), claim.installationId, claim.ownerId, claim.fence]
    );
    return result.changes === 1;
  }

  async failed(claim: PluginOwnerClaim): Promise<boolean> {
    const result = await this.engine.query(
      `UPDATE plugin_installation_owners SET state = 'release_failed'
        WHERE installation_id = ? AND owner_id = ? AND fence = ?
          AND state IN ('preparing', 'active')`,
      [claim.installationId, claim.ownerId, claim.fence]
    );
    return result.changes === 1;
  }

  async outstanding(installationId: string): Promise<number> {
    const row = (
      await this.engine.query(
        `SELECT COUNT(*) AS count FROM plugin_installation_owners
          WHERE installation_id = ? AND state <> 'released'`,
        [installationId]
      )
    ).rows[0];
    return Number(row?.['count'] ?? 0);
  }

  async status(tenantId: string, installationId: string, now: Date): Promise<PluginOwnerStatus> {
    const row = (
      await this.engine.query(
        `SELECT SUM(CASE WHEN o.state = 'preparing' THEN 1 ELSE 0 END) AS preparing,
              SUM(CASE WHEN o.state = 'active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN o.state = 'release_failed' THEN 1 ELSE 0 END) AS release_failed,
              SUM(CASE WHEN o.state = 'released' THEN 1 ELSE 0 END) AS released,
              SUM(CASE WHEN o.state <> 'released' AND o.lease_expires_at < ? THEN 1 ELSE 0 END) AS expired,
              MAX(CASE WHEN o.owner_id = 'legacy-unconfirmed' AND o.state <> 'released' THEN 1 ELSE 0 END)
                AS legacy_unconfirmed
         FROM plugin_installation_owners o
         JOIN plugin_installations i ON i.id = o.installation_id
        WHERE i.tenant_id = ? AND i.id = ?`,
        [now.toISOString(), tenantId, installationId]
      )
    ).rows[0];
    return {
      preparing: Number(row?.['preparing'] ?? 0),
      active: Number(row?.['active'] ?? 0),
      releaseFailed: Number(row?.['release_failed'] ?? 0),
      released: Number(row?.['released'] ?? 0),
      expired: Number(row?.['expired'] ?? 0),
      legacyUnconfirmed: Number(row?.['legacy_unconfirmed'] ?? 0) === 1
    };
  }

  async releaseTargets(ownerId: string): Promise<PluginOwnerClaim[]> {
    const { rows } = await this.engine.query(
      `SELECT o.installation_id, o.owner_id, o.fence, o.lease_expires_at
         FROM plugin_installation_owners o
         JOIN plugin_installations i ON i.id = o.installation_id
        WHERE o.owner_id = ? AND o.state IN ('preparing', 'active', 'release_failed')
          AND i.observed_state = 'releasing'
        ORDER BY i.created_at, i.id LIMIT 100`,
      [ownerId]
    );
    return rows.map(claimOf);
  }

  async finalizeReady(limit: number, now: Date): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Plugin owner reconciliation limit is invalid');
    const candidates = await this.engine.query(
      `SELECT i.id FROM plugin_installations i
        WHERE i.observed_state = 'releasing'
          AND i.desired_state IN ('disabled', 'uninstalled')
          AND NOT EXISTS (
            SELECT 1 FROM plugin_installation_owners o
             WHERE o.installation_id = i.id AND o.state <> 'released'
          )
        ORDER BY i.updated_at, i.id LIMIT ?`,
      [limit]
    );
    let finalized = 0;
    for (const candidate of candidates.rows) {
      const id = String(candidate['id']);
      const done = await this.engine.transact(async (tx) => {
        // Writing the installation first makes every owner claim wait for
        // this transition, and the next statement sees each one committed
        // before it.
        const held = await tx.query(
          `UPDATE plugin_installations SET updated_at = updated_at
            WHERE id = ? AND observed_state = 'releasing'
              AND desired_state IN ('disabled', 'uninstalled')`,
          [id]
        );
        if (held.changes !== 1) return false;
        const outstanding = await tx.query(
          `SELECT 1 FROM plugin_installation_owners
            WHERE installation_id = ? AND state <> 'released' LIMIT 1`,
          [id]
        );
        if (outstanding.rows.length) return false;
        await tx.query(
          `UPDATE plugin_installations
              SET observed_state = CASE WHEN desired_state = 'uninstalled'
                                        THEN 'tombstoned' ELSE 'installed_disabled' END,
                  activated_at = NULL,
                  last_error = NULL,
                  revoked_at = CASE WHEN desired_state = 'uninstalled' THEN ? ELSE revoked_at END,
                  control_version = control_version + 1, updated_at = ?
            WHERE id = ?`,
          [now.toISOString(), now.toISOString(), id]
        );
        return true;
      });
      if (done) finalized += 1;
    }
    return finalized;
  }
}
