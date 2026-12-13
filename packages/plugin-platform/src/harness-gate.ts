/**
 * Durable ControlGate over the plugin-platform tables.
 *
 * Implements `@keeco/harness`'s ControlGate on migration 0146's
 * `plugin_management_operations` / `plugin_operation_resources` /
 * `plugin_cleanup_tasks` tables plus the existing `plugin_installations`
 * control_version CAS. Serialization inside one process comes from the
 * coordinator's queue; correctness across processes comes from THIS gate:
 * the CAS on control_version, the unsettled-idempotency-key partial unique
 * index, and phase/resource records that survive requester disconnect and
 * process crash.
 */

import * as crypto from 'node:crypto';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import {
  HarnessErrorCode,
  HarnessOperationError,
  type ControlGate,
  type InstallationActivation,
  type ManagementOperationKind,
  type ManagementOutcome,
  type PersistedOperationRecord,
  type ResourceAcquisitionRecord
} from '@keeco/harness';

/** The process identity whose fence owns unsettled operations. */
export interface ControlGateOptions {
  readonly engine: StorageEngine;
  readonly ownerId: string;
  readonly fence: string;
  /** Who performs management actions; recorded on every operation row. */
  readonly actor: string;
  /** The clock of every heartbeat and staleness comparison. */
  readonly now?: () => Date;
}

type Row = Record<string, EngineValue>;

const iso = (value: EngineValue | undefined) => new Date(String(value)).toISOString();

function toRecord(row: Row, resources: ResourceAcquisitionRecord[]): PersistedOperationRecord {
  return {
    operationId: String(row['operation_id']),
    installationId: String(row['installation_id']),
    kind: row['kind'] as ManagementOperationKind,
    ...(row['target_version'] != null ? { targetVersion: String(row['target_version']) } : {}),
    startControlVersion: Number(row['start_control_version']),
    phase: row['phase'] as PersistedOperationRecord['phase'],
    resources,
    startedAt: iso(row['started_at']),
    ownerFence: String(row['owner_fence']),
    lastProgressAt: iso(row['last_progress_at']),
    adopted: Number(row['adopted']) === 1
  };
}

const OPERATION_COLUMNS = `operation_id, installation_id, kind, idempotency_key, actor, target_version,
  start_control_version, phase, result_kind, outcome, owner_fence, started_at, settled_at,
  intent_digest, last_progress_at, adopted`;

/**
 * Every method is safe to call from any process of the deployment; only the
 * compare-and-sets and the unique indexes decide who wins.
 */
export class SqlControlGate implements ControlGate {
  private readonly engine: StorageEngine;
  private readonly now: () => Date;

  constructor(private readonly options: ControlGateOptions) {
    this.engine = options.engine;
    this.now = options.now ?? (() => new Date());
  }

  async begin(input: {
    installationId: string;
    operationId: string;
    kind: ManagementOperationKind;
    expectedControlVersion: number;
    idempotencyKey: string;
    intentDigest: string;
    actorId?: string;
    targetVersion?: string;
  }): Promise<{ controlVersion: number; replayed?: ManagementOutcome }> {
    return this.engine.transact(async (tx) => {
      // Idempotent replay first: one live row per (installation, key).
      const prior = (
        await tx.query(
          `SELECT ${OPERATION_COLUMNS} FROM plugin_management_operations
           WHERE installation_id = ? AND idempotency_key = ?
           ORDER BY started_at DESC LIMIT 1`,
          [input.installationId, input.idempotencyKey]
        )
      ).rows[0];
      if (prior) {
        if (prior['kind'] !== input.kind)
          throw new HarnessOperationError({
            code: HarnessErrorCode.controlVersionConflict,
            phase: 'resolve',
            operationId: input.operationId,
            installationId: input.installationId,
            reason: `idempotency key ${input.idempotencyKey} already names a ${String(prior['kind'])} operation`,
            retryable: false
          });
        // The key binds the full intent: the same key with other content is a
        // different operation, refused and never replayed. A row without a
        // digest matches nothing.
        if (prior['intent_digest'] !== input.intentDigest)
          throw new HarnessOperationError({
            code: HarnessErrorCode.controlVersionConflict,
            phase: 'resolve',
            operationId: input.operationId,
            installationId: input.installationId,
            reason: `idempotency key ${input.idempotencyKey} names a different intent (digest mismatch)`,
            retryable: false
          });
        if (prior['settled_at'] !== null) {
          const outcome =
            prior['outcome'] === null
              ? null
              : (JSON.parse(String(prior['outcome'])) as ManagementOutcome | null);
          return {
            controlVersion: Number(prior['start_control_version']),
            ...(outcome ? { replayed: outcome } : {})
          };
        }
        // Only the owning fence continues its own unsettled operation;
        // recovery adopts a dead holder's row first. Ownership is classified
        // before any version reasoning, so a foreign fence never learns
        // whether the reservation is still live.
        if (prior['owner_fence'] !== this.options.fence)
          throw new HarnessOperationError({
            code: HarnessErrorCode.operationRevoked,
            phase: 'resolve',
            operationId: String(prior['operation_id']),
            installationId: input.installationId,
            reason: `unsettled operation ${String(prior['operation_id'])} is owned by fence ${String(prior['owner_fence'])}; recovery must adopt it before this process continues it`,
            retryable: false
          });
        // The owner continues under the original reservation: the live
        // control version must still equal the reservation's start version.
        const live = await tx.query(
          'SELECT control_version FROM plugin_installations WHERE id = ?',
          [input.installationId]
        );
        const liveVersion = Number(live.rows[0]?.['control_version']);
        const startVersion = Number(prior['start_control_version']);
        if (live.rows.length !== 1 || liveVersion !== startVersion)
          throw new HarnessOperationError({
            code: HarnessErrorCode.controlVersionConflict,
            phase: 'resolve',
            operationId: String(prior['operation_id']),
            installationId: input.installationId,
            reason: `unsettled operation ${String(prior['operation_id'])} holds control version ${startVersion}, but the installation is at ${
              Number.isFinite(liveVersion) ? liveVersion : 'unknown'
            }; re-submit the intent`,
            retryable: false
          });
        return { controlVersion: startVersion };
      }
      const now = this.now().toISOString();
      const cas = await tx.query(
        `UPDATE plugin_installations
         SET control_version = control_version + 1, updated_at = ?
         WHERE id = ? AND control_version = ?
         RETURNING control_version`,
        [now, input.installationId, input.expectedControlVersion]
      );
      if (cas.rows.length !== 1)
        throw new HarnessOperationError({
          code: HarnessErrorCode.controlVersionConflict,
          phase: 'resolve',
          operationId: input.operationId,
          installationId: input.installationId,
          reason: `control version ${input.expectedControlVersion} is no longer current`,
          retryable: true
        });
      const controlVersion = Number(cas.rows[0]!['control_version']);
      await tx.query(
        `INSERT INTO plugin_management_operations
           (operation_id, installation_id, kind, idempotency_key, actor, target_version,
            start_control_version, phase, owner_fence, intent_digest, started_at, last_progress_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'resolve', ?, ?, ?, ?)`,
        [
          input.operationId,
          input.installationId,
          input.kind,
          input.idempotencyKey,
          input.actorId ?? this.options.actor,
          input.targetVersion ?? null,
          controlVersion,
          this.options.fence,
          input.intentDigest,
          now,
          now
        ]
      );
      return { controlVersion };
    });
  }

  async progress(
    operationId: string,
    phase: PersistedOperationRecord['phase'],
    resources?: readonly ResourceAcquisitionRecord[]
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      const now = this.now().toISOString();
      // Only the owning fence advances a live operation, and every transition
      // refreshes the heartbeat that recovery's claim window reads.
      const updated = await tx.query(
        `UPDATE plugin_management_operations
         SET phase = ?, last_progress_at = ?
         WHERE operation_id = ? AND settled_at IS NULL AND owner_fence = ?`,
        [phase, now, operationId, this.options.fence]
      );
      if (updated.changes !== 1)
        throw new HarnessOperationError({
          code: HarnessErrorCode.operationRevoked,
          phase,
          operationId,
          reason:
            'operation is not live under this fence; it settled, never began, or was adopted elsewhere',
          retryable: false
        });
      for (const resource of resources ?? [])
        await tx.query(
          `INSERT INTO plugin_operation_resources (operation_id, resource_key, acquired_at)
           VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
          [operationId, resource.key, now]
        );
    });
  }

  async commit(
    operationId: string,
    outcome: ManagementOutcome,
    activation?: InstallationActivation
  ): Promise<void> {
    if (activation) return this.commitActivation(operationId, outcome, activation);
    // Applied and restart-required outcomes also require the installation's
    // live control version to still equal the start version, unless the row
    // was adopted: the original holder's window is spent and the row must
    // not stay unsettled forever. Failure outcomes settle under ownership.
    const versionGuarded = outcome.kind === 'applied' || outcome.kind === 'restart-required';
    const settled = await this.engine.query(
      `UPDATE plugin_management_operations
       SET result_kind = ?, outcome = ?, settled_at = ?
       WHERE operation_id = ?
         AND settled_at IS NULL
         AND owner_fence = ?
         AND (
           ? = 0
           OR adopted
           OR start_control_version =
             (SELECT i.control_version FROM plugin_installations i
               WHERE i.id = plugin_management_operations.installation_id)
         )`,
      [
        outcome.kind,
        JSON.stringify(outcome),
        this.now().toISOString(),
        operationId,
        this.options.fence,
        versionGuarded ? 1 : 0
      ]
    );
    if (settled.changes === 1) return;
    // The refusal says whether the desired state was raced (retry under a
    // new reservation) or the operation was taken away.
    const row = (
      await this.engine.query(
        `SELECT o.installation_id, o.owner_fence, o.settled_at, o.adopted, o.start_control_version,
                i.control_version AS live_control_version
         FROM plugin_management_operations o
         LEFT JOIN plugin_installations i ON i.id = o.installation_id
         WHERE o.operation_id = ?`,
        [operationId]
      )
    ).rows[0];
    if (
      row &&
      row['settled_at'] === null &&
      row['owner_fence'] === this.options.fence &&
      versionGuarded &&
      Number(row['adopted']) !== 1 &&
      Number(row['live_control_version']) !== Number(row['start_control_version'])
    )
      throw new HarnessOperationError({
        code: HarnessErrorCode.controlVersionConflict,
        phase: 'commit',
        operationId,
        installationId: String(row['installation_id']),
        reason: `installation control version moved from ${String(row['start_control_version'])} to ${String(row['live_control_version'])}; the applied outcome is refused`,
        retryable: false
      });
    throw new HarnessOperationError({
      code: HarnessErrorCode.operationRevoked,
      phase: 'commit',
      operationId,
      reason:
        'operation is not live under this fence; it settled or was adopted elsewhere before this commit',
      retryable: false
    });
  }

  private async commitActivation(
    operationId: string,
    outcome: ManagementOutcome,
    activation: InstallationActivation
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      const identity = await tx.query(
        'SELECT installation_id FROM plugin_management_operations WHERE operation_id = ?',
        [operationId]
      );
      const installationId = identity.rows[0]?.['installation_id'];
      if (installationId == null) throw new Error('management operation not found');
      // Installation first, then the operation, as begin() takes them. Each
      // is written before it is read, so it stays as read until commit.
      await tx.query('UPDATE plugin_installations SET updated_at = updated_at WHERE id = ?', [
        installationId
      ]);
      await tx.query(
        'UPDATE plugin_management_operations SET phase = phase WHERE operation_id = ?',
        [operationId]
      );
      const installation = await tx.query(
        'SELECT control_version, package_id FROM plugin_installations WHERE id = ?',
        [installationId]
      );
      const row = (
        await tx.query(
          `SELECT settled_at, owner_fence, start_control_version FROM plugin_management_operations
            WHERE operation_id = ?`,
          [operationId]
        )
      ).rows[0];
      if (!row || row['settled_at'] !== null || row['owner_fence'] !== this.options.fence)
        throw new HarnessOperationError({
          code: HarnessErrorCode.operationRevoked,
          phase: 'commit',
          operationId,
          reason: 'operation is no longer owned and unsettled',
          retryable: false
        });
      if (
        Number(installation.rows[0]?.['control_version']) !== Number(row['start_control_version'])
      )
        throw new HarnessOperationError({
          code: HarnessErrorCode.controlVersionConflict,
          phase: 'commit',
          operationId,
          installationId: String(installationId),
          reason: 'installation changed during candidate preparation',
          retryable: false
        });
      if (outcome.kind !== 'applied')
        throw new Error('Only applied operations may change effective installation state');
      const now = this.now().toISOString();
      await tx.query(
        'UPDATE plugin_installations SET effective_version = effective_version + 1 WHERE id = ?',
        [installationId]
      );
      if (activation.packageChange) {
        const change = activation.packageChange;
        if (installation.rows[0]?.['package_id'] !== change.fromPackageId)
          throw new Error('package head changed');
        await tx.query(
          `INSERT INTO plugin_installation_versions
            (id, installation_id, package_id, dependency_lock, configuration_asset, publication_id)
           SELECT ?, i.id, i.package_id, i.dependency_lock,
             COALESCE((SELECT a.content FROM plugin_configuration_revisions r
               JOIN plugin_configuration_assets a ON a.installation_id = r.installation_id
                 AND a.asset_digest = r.asset_digest
               WHERE r.installation_id = i.id AND r.effective_at IS NOT NULL LIMIT 1), '[]'),
             (SELECT publication_id FROM plugin_instance_associations
               WHERE installation_id = i.id AND state = 'active' AND owner_id = ? LIMIT 1)
           FROM plugin_installations i WHERE i.id = ?`,
          [operationId, this.options.ownerId, installationId]
        );
        await tx.query(
          'UPDATE plugin_installations SET package_id = ?, dependency_lock = ?, updated_at = ? WHERE id = ?',
          [change.toPackageId, JSON.stringify(change.dependencyLock), now, installationId]
        );
      }
      if (activation.revisionId) {
        const revision = await tx.query(
          'SELECT id FROM plugin_configuration_revisions WHERE installation_id = ? AND id = ?',
          [installationId, activation.revisionId]
        );
        if (revision.rows.length !== 1)
          throw new Error('activation revision does not belong to installation');
        await tx.query(
          `UPDATE plugin_configuration_revisions SET effective_at = NULL
            WHERE installation_id = ? AND id <> ? AND effective_at IS NOT NULL`,
          [installationId, activation.revisionId]
        );
        await tx.query(
          `UPDATE plugin_configuration_revisions SET effective_at = ?, desired_at = ?
            WHERE installation_id = ? AND id = ?`,
          [now, now, installationId, activation.revisionId]
        );
      }
      if (activation.desiredState)
        await tx.query('UPDATE plugin_installations SET desired_state = ? WHERE id = ?', [
          activation.desiredState,
          installationId
        ]);
      const instance = activation.instance;
      if (
        instance &&
        (instance.ownerId !== this.options.ownerId || instance.ownerFence !== this.options.fence)
      )
        throw new Error('activation instance owner does not match operation owner');
      if (instance || activation.desiredState === 'disabled')
        await tx.query(
          `UPDATE plugin_instance_associations SET state = 'retiring', updated_at = ?
         WHERE installation_id = ? AND owner_id = ? AND state = 'active'`,
          [now, installationId, this.options.ownerId]
        );
      if (instance)
        await tx.query(
          `INSERT INTO plugin_instance_associations
        (id, installation_id, publication_id, entry_id, role, owner_id, owner_fence, scope_description,
         generation_id, state, effective_version, updated_at)
        VALUES (?, ?, ?, '(installation)', ?, ?, ?, ?, ?, 'active',
          (SELECT effective_version FROM plugin_installations WHERE id = ?), ?)
        ON CONFLICT (installation_id, publication_id, entry_id, owner_id) DO UPDATE SET
          generation_id = excluded.generation_id, owner_fence = excluded.owner_fence, state = 'active',
          effective_version = excluded.effective_version, updated_at = excluded.updated_at`,
          [
            crypto.randomUUID(),
            installationId,
            instance.publicationId,
            instance.role,
            instance.ownerId,
            instance.ownerFence,
            instance.scopeDescription,
            instance.generationId,
            installationId,
            now
          ]
        );
      await tx.query(
        `UPDATE plugin_management_operations SET result_kind = ?, outcome = ?,
        phase = 'commit', settled_at = ? WHERE operation_id = ?`,
        [outcome.kind, JSON.stringify(outcome), now, operationId]
      );
    });
  }

  async adoptStale(
    operationId: string,
    options: { readonly claimAfterMs: number }
  ): Promise<boolean> {
    // Stale liveness is the only evidence that permits claiming, so a claim
    // presents a positive window: with none, a heartbeat refreshed a moment
    // ago would count as dead, which is a steal.
    if (!(options.claimAfterMs > 0)) return false;
    const now = this.now();
    // Claimable only while the last heartbeat is older than the window; a
    // live owner racing this update keeps the row.
    const adopted = await this.engine.query(
      `UPDATE plugin_management_operations
       SET owner_fence = ?, adopted = ?, last_progress_at = ?
       WHERE operation_id = ?
         AND settled_at IS NULL
         AND last_progress_at < ?`,
      [
        this.options.fence,
        1,
        now.toISOString(),
        operationId,
        new Date(now.getTime() - options.claimAfterMs).toISOString()
      ]
    );
    return adopted.changes === 1;
  }

  async assertCurrent(installationId: string, expectedControlVersion: number): Promise<void> {
    const row = (
      await this.engine.query('SELECT control_version FROM plugin_installations WHERE id = ?', [
        installationId
      ])
    ).rows[0];
    if (!row || Number(row['control_version']) !== expectedControlVersion)
      throw new HarnessOperationError({
        code: HarnessErrorCode.controlVersionConflict,
        phase: 'commit',
        installationId,
        reason: `installation control version is ${
          row ? Number(row['control_version']) : 'unknown'
        }, expected ${expectedControlVersion}; refusing to commit against stale durable state`,
        retryable: false
      });
  }

  async listUnsettled(): Promise<readonly PersistedOperationRecord[]> {
    const operations = await this.engine.query(
      `SELECT ${OPERATION_COLUMNS} FROM plugin_management_operations WHERE settled_at IS NULL ORDER BY started_at`
    );
    const records: PersistedOperationRecord[] = [];
    for (const row of operations.rows) {
      const resources = await this.engine.query(
        'SELECT resource_key FROM plugin_operation_resources WHERE operation_id = ?',
        [row['operation_id']!]
      );
      records.push(
        toRecord(
          row,
          resources.rows.map((resource) => ({ key: String(resource['resource_key']) }))
        )
      );
    }
    return records;
  }

  /**
   * Records a release that failed or was interrupted as a cleanup task: the
   * task completes only when the resource owner confirms release; a timeout
   * is never a release.
   *
   * `tenantId` and `installationId` are the trusted association from durable
   * context, never derived from the resource key. A NULL tenant is platform
   * scope: visible only through the separately authorized platform surface
   * and to no tenant-scoped query.
   */
  async recordCleanupTask(input: {
    ownerId: string;
    resourceKey: string;
    stage: string;
    lastError: string;
    tenantId: string | null;
    installationId: string | null;
  }): Promise<void> {
    const now = this.now().toISOString();
    await this.engine.query(
      `INSERT INTO plugin_cleanup_tasks
         (id, owner_id, resource_key, stage, last_error, tenant_id, installation_id, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        input.ownerId,
        input.resourceKey,
        input.stage,
        input.lastError,
        input.tenantId,
        input.installationId,
        now,
        now
      ]
    );
  }

  /** Marks a cleanup task completed; only the confirming owner calls this. */
  async completeCleanupTask(resourceKey: string, ownerId: string): Promise<void> {
    await this.engine.query(
      `UPDATE plugin_cleanup_tasks SET completed_at = ?
       WHERE resource_key = ? AND owner_id = ? AND completed_at IS NULL`,
      [this.now().toISOString(), resourceKey, ownerId]
    );
  }

  /** Whether this gate's process still owns unsettled operations (recovery). */
  get currentFence(): string {
    return this.options.fence;
  }

  get owner(): string {
    return this.options.ownerId;
  }
}
