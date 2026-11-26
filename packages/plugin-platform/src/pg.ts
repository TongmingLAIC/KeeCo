import { standardPgRead, standardPgTransaction } from './standard-pg.js';
import { pluginOwnerSchema, type PluginOwner } from '@keeco/contracts';
import {
  StandardPluginError,
  type StandardPluginStore,
  type StandardState
} from './standard-types.js';
import type { Pool, PoolClient } from 'pg';
import type { InstallationPatch, PluginPlatformStore } from './port.js';
import {
  PluginPlatformError,
  type PluginInstallationRecord,
  type PluginPackageRecord
} from './types.js';

interface PackageRow {
  id: string;
  tenant_id: string;
  source_namespace: string;
  package_key: string;
  version: string;
  digest: string;
  content_digest: string | null;
  kind: string;
  trust: PluginPackageRecord['trust'];
  manifest: Record<string, unknown>;
  dependencies: PluginPackageRecord['dependencies'];
  status: PluginPackageRecord['status'];
  created_at: Date;
}

interface InstallationRow {
  id: string;
  tenant_id: string;
  package_id: string;
  scope_kind: PluginInstallationRecord['scopeKind'];
  scope_id: string | null;
  desired_state: PluginInstallationRecord['desiredState'];
  observed_state: PluginInstallationRecord['observedState'];
  control_version: number;
  effective_version: string | number;
  idempotency_key: string;
  dependency_lock: NonNullable<PluginInstallationRecord['dependencyLock']>;
  activated_at: Date | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

function toPackage(row: PackageRow): PluginPackageRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sourceNamespace: row.source_namespace,
    packageKey: row.package_key,
    version: row.version,
    digest: row.digest,
    ...(row.content_digest !== null ? { contentDigest: row.content_digest } : {}),
    kind: row.kind,
    trust: row.trust,
    manifest: row.manifest,
    dependencies: row.dependencies,
    status: row.status,
    createdAt: row.created_at.toISOString()
  };
}

function toInstallation(row: InstallationRow): PluginInstallationRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    packageId: row.package_id,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    desiredState: row.desired_state,
    observedState: row.observed_state,
    controlVersion: row.control_version,
    effectiveVersion: Number(row.effective_version),
    idempotencyKey: row.idempotency_key,
    dependencyLock: row.dependency_lock,
    activatedAt: row.activated_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokeReason: row.revoke_reason,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

const PACKAGE_COLUMNS = `id, tenant_id, source_namespace, package_key, version, digest, content_digest,
  kind, trust, manifest, dependencies, status, created_at`;
const INSTALLATION_COLUMNS = `id, tenant_id, package_id, scope_kind, scope_id, desired_state,
  observed_state, control_version, effective_version, idempotency_key, dependency_lock, activated_at, revoked_at, revoke_reason,
  last_error, created_at, updated_at`;

/**
 * PostgreSQL store (migration 0012). The CAS update writes only when the
 * stored control_version matches, inside one UPDATE. Dependency-sensitive
 * enable/release reservations also serialize by tenant before checking the
 * other installations; ordinary per-row CAS cannot protect that invariant.
 */
export class PgPluginPlatformStore implements PluginPlatformStore, StandardPluginStore {
  readonly standardDurability = 'postgres' as const;
  async activeStandardInstallations(
    limit: number,
    after?: { tenantId: string; installationId: string }
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new RangeError('Invalid scan limit');
    const result = await this.pool.query<{ tenantId: string; installationId: string }>(
      `SELECT i.tenant_id AS "tenantId",i.id AS "installationId" FROM plugin_installations i
       JOIN plugin_packages p ON p.id=i.package_id AND p.tenant_id=i.tenant_id
       WHERE p.source_namespace IN ('bundle','agent-plugins','keeco-manifest') AND i.desired_state='enabled' AND i.observed_state IN ('active','partially_active')
       ${after ? 'AND (i.tenant_id>$2 OR (i.tenant_id=$2 AND i.id>$3))' : ''} ORDER BY i.tenant_id,i.id LIMIT $1`,
      after ? [limit, after.tenantId, after.installationId] : [limit]
    );
    return result.rows;
  }
  async ownerOf(tenantId: string): Promise<PluginOwner> {
    return pluginOwnerSchema.parse(
      this.resolveOwner ? await this.resolveOwner(tenantId) : { kind: 'enterprise', id: tenantId }
    );
  }
  private async withTenantReservation<T>(
    tenantId: string,
    operation: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Both enable and release reserve under the same tenant key. Resource
      // acquisition happens after commit, while the visible transition state
      // keeps a dependency from being released during that acquisition.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(
          jsonb_build_array('plugin-lifecycle', $1::text)::text, 0))`,
        [tenantId]
      );
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async transactStandard<T>(tenantId: string, mutate: (state: StandardState) => T): Promise<T> {
    return standardPgTransaction(this.pool, tenantId, await this.ownerOf(tenantId), mutate);
  }
  async readStandard<T>(tenantId: string, read: (state: StandardState) => T): Promise<T> {
    return standardPgRead(this.pool, tenantId, await this.ownerOf(tenantId), read);
  }
  async pendingStandardTransitions(
    limit: number,
    after?: { tenantId: string; installationId: string }
  ): Promise<{ tenantId: string; installationId: string }[]> {
    const query = async (cursor?: { tenantId: string; installationId: string }) =>
      this.pool.query<{ tenant_id: string; id: string }>(
        `SELECT tenant_id, id FROM plugin_standard_controls
       WHERE record->>'phase' IN ('activating', 'activation_failed', 'releasing')
         AND ($2::text IS NULL OR (tenant_id, id) > ($2::text, $3::text))
       ORDER BY tenant_id, id LIMIT $1`,
        [limit, cursor?.tenantId ?? null, cursor?.installationId ?? null]
      );
    let result = await query(after);
    if (!result.rows.length && after) result = await query();
    return result.rows.map((row) => ({ tenantId: row.tenant_id, installationId: row.id }));
  }
  async withStandardTransitionLock<T>(
    tenantId: string,
    installationId: string,
    run: () => Promise<T>
  ): Promise<T> {
    // Owner IO and companion-row transactions need a second connection while
    // this session owns the advisory lock. Fail instead of waiting forever.
    if ((this.pool.options.max ?? 10) < 2)
      throw new StandardPluginError(
        'owner_unavailable',
        'Standard lifecycle transitions require two database connections'
      );
    const client = await this.pool.connect();
    let locked = false;
    try {
      const claim = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(hashtextextended(
          jsonb_build_array('standard-release', $1::text, $2::text)::text, 0)) AS locked`,
        [tenantId, installationId]
      );
      locked = claim.rows[0]?.locked === true;
      if (!locked)
        throw new StandardPluginError(
          'operation_pending',
          'Transition is owned by another process'
        );
      return await run();
    } finally {
      try {
        if (locked)
          await client.query(
            `SELECT pg_advisory_unlock(hashtextextended(
              jsonb_build_array('standard-release', $1::text, $2::text)::text, 0))`,
            [tenantId, installationId]
          );
      } finally {
        client.release();
      }
    }
  }
  constructor(
    private readonly pool: Pool,
    private readonly resolveOwner?: (tenantId: string) => Promise<PluginOwner>
  ) {}

  async insertPackage(record: PluginPackageRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version,
         digest, content_digest, kind, trust, manifest, dependencies, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        record.id,
        record.tenantId,
        record.sourceNamespace,
        record.packageKey,
        record.version,
        record.digest,
        record.contentDigest ?? null,
        record.kind,
        record.trust,
        JSON.stringify(record.manifest),
        JSON.stringify(record.dependencies),
        record.status,
        record.createdAt
      ]
    );
  }

  /**
   * R07: seal the installed content identity on a package row — written by
   * the content-install path the moment bytes land in the package store, so
   * every later enable locates content by its full immutable identity.
   */
  async sealContentDigest(
    tenantId: string,
    packageId: string,
    contentDigest: string
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE plugin_packages SET content_digest = $3
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, packageId, contentDigest]
    );
    if (result.rowCount !== 1)
      throw new PluginPlatformError(
        'plugin_not_found',
        `plugin package ${packageId} not found for content sealing`
      );
  }

  async findPackage(tenantId: string, id: string): Promise<PluginPackageRecord | undefined> {
    const result = await this.pool.query<PackageRow>(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id]
    );
    return result.rows[0] ? toPackage(result.rows[0]) : undefined;
  }

  async findPackageVersion(
    tenantId: string,
    sourceNamespace: string,
    packageKey: string,
    version: string
  ): Promise<PluginPackageRecord | undefined> {
    const result = await this.pool.query<PackageRow>(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages
       WHERE tenant_id = $1 AND source_namespace = $2 AND package_key = $3 AND version = $4`,
      [tenantId, sourceNamespace, packageKey, version]
    );
    return result.rows[0] ? toPackage(result.rows[0]) : undefined;
  }

  async listPackages(tenantId: string): Promise<PluginPackageRecord[]> {
    const result = await this.pool.query<PackageRow>(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages WHERE tenant_id = $1 ORDER BY id`,
      [tenantId]
    );
    return result.rows.map(toPackage);
  }

  async insertInstallation(record: PluginInstallationRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const identity = await client.query<{ source_namespace: string; package_key: string }>(
        `SELECT source_namespace, package_key FROM plugin_packages
         WHERE tenant_id = $1 AND id = $2`,
        [record.tenantId, record.packageId]
      );
      const pkg = identity.rows[0];
      if (!pkg) throw new PluginPlatformError('plugin_not_found', 'package not found');
      // The preflight read in the service is useful for a prompt error, but
      // cannot serialize installs on separate API processes. Hold this
      // transaction-scoped key lock through the duplicate check and INSERT.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(
          jsonb_build_array($1::text, $2::text, $3::text)::text, 0))`,
        [record.tenantId, pkg.source_namespace, pkg.package_key]
      );
      const existing = await client.query<{ id: string }>(
        `SELECT i.id FROM plugin_installations i
         JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
         WHERE i.tenant_id = $1 AND p.source_namespace = $2 AND p.package_key = $3
           AND i.observed_state <> 'tombstoned'
         LIMIT 1`,
        [record.tenantId, pkg.source_namespace, pkg.package_key]
      );
      if (existing.rows[0])
        throw new PluginPlatformError(
          'plugin_conflict',
          `${pkg.source_namespace}/${pkg.package_key} is already installed (${existing.rows[0].id})`
        );
      await client.query(
        `INSERT INTO plugin_installations (id, tenant_id, package_id, scope_kind, scope_id,
         desired_state, observed_state, control_version, idempotency_key, dependency_lock,
         activated_at, revoked_at, revoke_reason, last_error, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
        [
          record.id,
          record.tenantId,
          record.packageId,
          record.scopeKind,
          record.scopeId,
          record.desiredState,
          record.observedState,
          record.controlVersion,
          record.idempotencyKey,
          JSON.stringify(record.dependencyLock ?? []),
          record.activatedAt,
          record.revokedAt,
          record.revokeReason,
          record.lastError,
          record.createdAt,
          record.updatedAt
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async findInstallation(
    tenantId: string,
    id: string
  ): Promise<PluginInstallationRecord | undefined> {
    const result = await this.pool.query<InstallationRow>(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id]
    );
    return result.rows[0] ? toInstallation(result.rows[0]) : undefined;
  }

  async findInstallationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<PluginInstallationRecord | undefined> {
    const result = await this.pool.query<InstallationRow>(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
       WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenantId, idempotencyKey]
    );
    return result.rows[0] ? toInstallation(result.rows[0]) : undefined;
  }

  async updateInstallation(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    patch: InstallationPatch
  ): Promise<boolean> {
    const sets: string[] = ['control_version = control_version + 1', 'updated_at = $1'];
    const params: (string | number | null)[] = [patch.updatedAt];
    const push = (column: string, value: string | null): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.desiredState !== undefined) push('desired_state', patch.desiredState);
    if (patch.observedState !== undefined) push('observed_state', patch.observedState);
    if (patch.activatedAt !== undefined) push('activated_at', patch.activatedAt);
    if (patch.revokedAt !== undefined) push('revoked_at', patch.revokedAt);
    if (patch.revokeReason !== undefined) push('revoke_reason', patch.revokeReason);
    if (patch.lastError !== undefined) push('last_error', patch.lastError);
    params.push(tenantId, id, expectedControlVersion);
    const result = await this.pool.query(
      `UPDATE plugin_installations SET ${sets.join(', ')}
       WHERE tenant_id = $${params.length - 2} AND id = $${params.length - 1}
         AND control_version = $${params.length}`,
      params
    );
    return result.rowCount === 1;
  }

  async reserveEnable(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string
  ): Promise<boolean> {
    return this.withTenantReservation(tenantId, async (client) => {
      const selected = await client.query<InstallationRow>(
        `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id]
      );
      const installation = selected.rows[0] ? toInstallation(selected.rows[0]) : undefined;
      if (!installation || installation.controlVersion !== expectedControlVersion) return false;
      for (const entry of installation.dependencyLock ?? []) {
        if (entry.packageId === installation.packageId) continue;
        const live = await client.query<{ id: string }>(
          `SELECT id FROM plugin_installations
           WHERE tenant_id = $1 AND package_id = $2
             AND desired_state = 'enabled' AND observed_state = 'active'
             AND revoked_at IS NULL
             AND (scope_kind = 'tenant' OR
               (scope_kind = $3 AND scope_id IS NOT DISTINCT FROM $4))
           LIMIT 1`,
          [tenantId, entry.packageId, installation.scopeKind, installation.scopeId]
        );
        if (!live.rows[0])
          throw new PluginPlatformError(
            'plugin_dependency_missing',
            `dependency ${entry.sourceNamespace}/${entry.packageKey}@${entry.version} is not active in this scope`
          );
      }
      const reserved = await client.query(
        `UPDATE plugin_installations
         SET desired_state = 'enabled', observed_state = 'activating',
             activated_at = NULL, last_error = NULL,
             control_version = control_version + 1, updated_at = $4
         WHERE tenant_id = $1 AND id = $2 AND control_version = $3`,
        [tenantId, id, expectedControlVersion, updatedAt]
      );
      return reserved.rowCount === 1;
    });
  }

  async reserveRelease(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string,
    desiredState?: 'disabled' | 'uninstalled',
    revokeReason?: string | null
  ): Promise<boolean> {
    return this.withTenantReservation(tenantId, async (client) => {
      const selected = await client.query<InstallationRow>(
        `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id]
      );
      const installation = selected.rows[0] ? toInstallation(selected.rows[0]) : undefined;
      if (!installation || installation.controlVersion !== expectedControlVersion) return false;
      const dependency = await client.query<{
        source_namespace: string;
        package_key: string;
        version: string;
      }>(
        `SELECT source_namespace, package_key, version FROM plugin_packages
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, installation.packageId]
      );
      const dependencyPackage = dependency.rows[0];
      if (!dependencyPackage) return false;
      const dependents = await client.query<{
        id: string;
        package_id: string;
        dependency_lock: NonNullable<PluginInstallationRecord['dependencyLock']>;
        source_namespace: string;
        package_key: string;
        dependencies: PluginPackageRecord['dependencies'];
      }>(
        `SELECT i.id, i.package_id, i.dependency_lock,
                p.source_namespace, p.package_key, p.dependencies
         FROM plugin_installations i
         JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
         WHERE i.tenant_id = $1 AND i.id <> $2
           AND i.desired_state = 'enabled'
           AND i.observed_state IN ('activating', 'active', 'releasing', 'failed')
           AND i.revoked_at IS NULL
           AND ($3::text = 'tenant' OR
             (i.scope_kind = $3 AND i.scope_id IS NOT DISTINCT FROM $4))`,
        [tenantId, id, installation.scopeKind, installation.scopeId]
      );
      for (const candidate of dependents.rows) {
        const pinned = candidate.dependency_lock?.some(
          (entry) =>
            entry.packageId === installation.packageId && entry.packageId !== candidate.package_id
        );
        const legacy =
          !candidate.dependency_lock?.length &&
          candidate.dependencies.some(
            (declared) =>
              declared.sourceNamespace === dependencyPackage.source_namespace &&
              declared.packageKey === dependencyPackage.package_key &&
              (declared.version === undefined || declared.version === dependencyPackage.version)
          );
        if (pinned || legacy)
          throw new PluginPlatformError(
            'plugin_dependency_conflict',
            `plugin ${candidate.source_namespace}/${candidate.package_key} requires this installation`
          );
      }
      const reserved = await client.query(
        `UPDATE plugin_installations
         SET observed_state = 'releasing', control_version = control_version + 1,
             desired_state = COALESCE($5, desired_state),
             revoke_reason = CASE WHEN $5 IS NULL THEN revoke_reason ELSE $6 END,
             updated_at = $4
         WHERE tenant_id = $1 AND id = $2 AND control_version = $3`,
        [
          tenantId,
          id,
          expectedControlVersion,
          updatedAt,
          desiredState ?? null,
          revokeReason ?? null
        ]
      );
      return reserved.rowCount === 1;
    });
  }

  async listInstallations(tenantId: string): Promise<PluginInstallationRecord[]> {
    const result = await this.pool.query<InstallationRow>(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
       WHERE tenant_id = $1 ORDER BY created_at, id`,
      [tenantId]
    );
    return result.rows.map(toInstallation);
  }
}
