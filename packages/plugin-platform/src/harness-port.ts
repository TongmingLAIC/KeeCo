import { lockDependencies } from './dependencies.js';
/**
 * Installation records → unified host port (handoff B02).
 *
 * This is where the platform's persisted facts meet the harness: an
 * installation's tenant/scope/package/dependency-lock/control-version and
 * its configuration revision become a generation mounted through the role's
 * HarnessBootstrap, and every lifecycle action runs through the
 * LifecycleCoordinator over the durable PgControlGate. The installation row
 * stays the desired-state authority; the host generation is the observed
 * runtime; the operation rows carry the recoverable in-between (§10.2/§10.6).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  HarnessErrorCode,
  HarnessOperationError,
  LifecycleCoordinator,
  ModuleResolver,
  PackageStore,
  buildClosure,
  classifyConfigChange,
  compileNativeProfile,
  configurationRevision,
  defaultDeploymentPolicy,
  loadPackageProfileLayers,
  parseBundlePatch,
  sanitizeReason,
  type ArchiveEntry,
  type ArchiveReader,
  type CompiledProfile,
  type ConfigurationRevisionRecord,
  type DeploymentPatchPolicy,
  type BundlePackageManifest,
  type EntryOptions,
  type ManagementOutcome,
  type ManagementRequest,
  type PackageDescriptor,
  type ProfileLayer
} from '@keeco/harness';
import { PgControlGate } from './harness-gate.js';
import type { PluginInstallationRecord, PluginPackageRecord } from './types.js';
import type { PluginPlatformStore } from './port.js';

/** Everything the port needs to mount generations for one process role. */
export interface HarnessInstallationPortOptions {
  readonly pool: Pool;
  readonly store: PluginPlatformStore;
  readonly packageStore: PackageStore;
  /** Structural: the process's harness bootstrap (mount/acquire/drain/snapshot/release + active generation). */
  readonly bootstrap: HarnessBootstrapPort;
  readonly ownerId: string;
  readonly fence: string;
  readonly actor: string;
  readonly role: 'api' | 'worker' | 'cli' | 'acp';
  /**
   * Where installation configuration assets are read from. Absent (the
   * normal case), enable resolution and startup reconcile read the durable
   * byte store (0156) through `readConfigurationAsset`.
   */
  readonly configurationAssetReader?: (installationId: string) => Promise<string | undefined>;
  /**
   * R05: how long a foreign-owner operation's last durable heartbeat must be
   * stale before recovery may claim it. Generous by default — a live owner's
   * long phase (drain, release) must never look like process residue.
   */
  readonly recoveryClaimTtlMs?: number;
  /** R06: explicit deployment policy over upstream patch features (C02.5). */
  readonly deploymentPolicy?: DeploymentPatchPolicy;
}

/** One enable/disable request against an installation (handoff §15.1). */
export interface InstallationLifecycleRequest {
  /** Set by the trusted caller after checking the management credential. */
  readonly actorId?: string;
  readonly installationId: string;
  readonly tenantId: string;
  readonly expectedControlVersion: number;
  readonly idempotencyKey: string;
  /** Configuration asset to seal as the next revision (enable/configure). */
  readonly configurationAsset?: string;
}

/**
 * The unified lifecycle surface over plugin-platform persistence: durable
 * operations, configuration revisions, and role-bound generation mounts.
 */
export class HarnessInstallationService {
  readonly gate: PgControlGate;
  readonly coordinator: LifecycleCoordinator;

  constructor(
    private readonly options: HarnessInstallationPortOptions,
    private readonly mode: 'release' | 'development' = 'release'
  ) {
    this.gate = new PgControlGate({
      pool: options.pool,
      ownerId: options.ownerId,
      fence: options.fence,
      actor: options.actor
    });
    // R05: the coordinator re-reads the durable control version before an
    // applied outcome may commit — the gate's connection is the authority.
    this.coordinator = new LifecycleCoordinator(this.gate, {
      assertCurrent: (installationId, controlVersion) =>
        this.gate.assertCurrent(installationId, controlVersion)
    });
  }

  /** Promotion requires durable platform authority and an operator-provisioned byte whitelist. */
  async promoteTrustedPackage(
    actor: { tenantId: string; userId: string },
    packageId: string
  ): Promise<void> {
    const promoted = await this.options.pool.query(
      `UPDATE plugin_packages p SET trust='trusted'
       WHERE p.id=$1 AND p.tenant_id=$2 AND p.status='available'
         AND EXISTS (SELECT 1 FROM identity_users u
           JOIN identity_tenants t ON t.id=u.tenant_id
           JOIN identity_user_roles ur ON ur.user_id=u.id
           JOIN identity_roles r ON r.id=ur.role_id
           WHERE u.id=$3 AND u.tenant_id=$2 AND u.status='active' AND t.status='active'
             AND t.kind NOT IN ('personal','team') AND r.code='system_admin' AND NOT r.deleted)
         AND EXISTS (SELECT 1 FROM plugin_trusted_content w
           WHERE w.name=CASE WHEN p.source_namespace='keeco' THEN '@keeco/'||p.package_key ELSE p.package_key END
             AND w.version=p.version AND w.content_digest=p.content_digest)`,
      [packageId, actor.tenantId, actor.userId]
    );
    if (promoted.rowCount !== 1)
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        retryable: false,
        reason:
          'Trusted promotion requires a platform administrator and an approved first-party content digest'
      });
  }

  /** Each process publishes liveness independently of potentially slow reconciliation. */
  async heartbeatOwner(): Promise<void> {
    await this.options.pool.query(
      `INSERT INTO plugin_harness_owners(owner_id,owner_fence,heartbeat_at)
      VALUES($1,$2,now()) ON CONFLICT(owner_id) DO UPDATE SET owner_fence=$2,heartbeat_at=now()`,
      [this.options.ownerId, this.options.fence]
    );
  }

  startMaintenance(onFailure: (error: unknown) => void): () => Promise<void> {
    let heartbeat: Promise<void> | undefined;
    let reconciliation: Promise<unknown> | undefined;
    const tick = setInterval(() => {
      if (!heartbeat)
        heartbeat = this.heartbeatOwner()
          .catch(onFailure)
          .finally(() => {
            heartbeat = undefined;
          });
      if (!reconciliation)
        reconciliation = this.reconcileInstallations({
          assetOf: (id) => this.readConfigurationAsset(id, 'effective')
        })
          .then((results) => {
            for (const result of results)
              if (result.action === 'failed') onFailure(new Error(result.reason));
          })
          .catch(onFailure)
          .finally(() => {
            reconciliation = undefined;
          });
    }, 10_000);
    tick.unref();
    return async () => {
      clearInterval(tick);
      await Promise.all([heartbeat, reconciliation]);
    };
  }

  private get claimTtlMs(): number {
    return this.options.recoveryClaimTtlMs ?? 120_000;
  }

  private get policy(): DeploymentPatchPolicy {
    return this.options.deploymentPolicy ?? defaultDeploymentPolicy;
  }

  /**
   * Acquire one package's content into the store (handoff §10.1 step 3—4,
   * C03.4): safe extraction with traversal/symlink/size defenses, then the
   * digest-addressed immutable directory a later enable resolves. Import
   * metadata alone never makes code loadable — content must exist here.
   */
  async installPackageContent(
    input: {
      readonly name: string;
      readonly version: string;
      readonly trust: 'trusted' | 'untrusted';
    },
    archive: ArchiveReader
  ): Promise<{ readonly contentDigest: string }> {
    const installed = await this.options.packageStore.install(
      {
        name: input.name,
        version: input.version,
        source: input.trust === 'trusted' ? 'builtin' : 'approved-archive',
        approval: {
          kind: input.trust === 'trusted' ? 'builtin' : 'approved-archive',
          approvedBy: this.options.actor,
          approvedAt: new Date().toISOString()
        },
        dependencies: {}
      },
      archive
    );
    return { contentDigest: installed.descriptor.contentDigest };
  }

  /**
   * Startup recovery (§10.6, R05): settle what this process may settle, and
   * only what no one else is actively working. Same-fence rows resume
   * (no-ops at fresh start). A foreign-fence row with a fresh heartbeat
   * belongs to a LIVE process elsewhere and is left to it. A foreign-fence
   * row whose heartbeat is stale past the claim TTL is adopted through the
   * liveness CAS — its resources are recorded as cleanup tasks and it
   * settles as `failed` with a recovery-manual fact, so the intent is
   * re-submittable under its original idempotency key without a stuck
   * unsettled row blocking it. Losing the adoption race reports `contested`.
   */
  async recoverUnsettledOperations(): Promise<
    readonly {
      readonly operationId: string;
      readonly action: 'resumed' | 'reclaimed' | 'live-elsewhere' | 'contested';
    }[]
  > {
    const actions = await this.coordinator.reconcile({
      current: this.options.fence,
      claimAfterMs: this.claimTtlMs,
      adopt: () => {}
    });
    const results: {
      operationId: string;
      action: 'resumed' | 'reclaimed' | 'live-elsewhere' | 'contested';
    }[] = [];
    for (const action of actions) {
      if (action.action === 'resume') {
        results.push({ operationId: action.operationId, action: 'resumed' });
        continue;
      }
      if (action.action === 'live-elsewhere') {
        results.push({ operationId: action.operationId, action: 'live-elsewhere' });
        continue;
      }
      const adopted = await this.gate.adoptStale(action.operationId, {
        claimAfterMs: this.claimTtlMs
      });
      if (!adopted) {
        results.push({ operationId: action.operationId, action: 'contested' });
        continue;
      }
      // R10.2: the adopted operation's installation supplies the trusted
      // tenancy for its cleanup tasks — resolved from the durable row, never
      // parsed from the resource_key string. A missing installation row
      // records platform-scope (NULL tenant, fail-closed for tenants).
      const cleanupTenancy = await this.cleanupTenancyOf(action.operation.installationId);
      for (const resource of action.operation.resources) {
        await this.gate.recordCleanupTask({
          ownerId: action.operation.ownerFence,
          resourceKey: resource.key,
          stage: action.operation.phase,
          lastError: 'operation left unsettled by a previous process',
          tenantId: cleanupTenancy.tenantId,
          installationId: action.operation.installationId
        });
      }
      // The adopted row settles under OUR fence (adoptStale flipped it); the
      // failure outcome needs no version compare — that window is spent.
      await this.gate.commit(action.operationId, {
        kind: 'failed',
        operationId: action.operationId,
        fact: {
          code: HarnessErrorCode.recoveryManual,
          phase: action.operation.phase,
          operationId: action.operationId,
          installationId: action.operation.installationId,
          ...(action.operation.targetVersion !== undefined
            ? { publicationId: action.operation.targetVersion }
            : {}),
          ownerId: action.operation.ownerFence,
          reason:
            'operation was left unsettled by a previous process; re-submit the intent under its idempotency key',
          retryable: true,
          cleanupConfirmed: false
        }
      });
      results.push({ operationId: action.operationId, action: 'reclaimed' });
    }
    return results;
  }

  /**
   * Startup remount (R05): every installation whose durable desired state is
   * enabled gets its generation mounted again on this process — after a
   * restart the observed runtime follows the desired state, it does not start
   * empty. An installation with an unsettled operation is skipped: recovery
   * owns its convergence, and its control version has already moved past
   * what a remount could pin.
   */
  async remountDesiredEnabled(): Promise<
    readonly { readonly installationId: string; readonly outcome: 'mounted' | 'skipped' }[]
  > {
    const results = await this.reconcileInstallations({
      assetOf: (id) => this.readConfigurationAsset(id, 'effective')
    });
    return results.map((row) => ({
      installationId: row.installationId,
      outcome:
        row.action === 'current' || row.action === 'switched'
          ? ('mounted' as const)
          : ('skipped' as const)
    }));
  }

  /**
   * P07 durable reconcile: converge this owner's live generations with the
   * committed durable head. Two gaps this closes:
   * - The post-commit crash window — the durable commit (association +
   *   effective revision + pinned closure) landed and the process died
   *   before `switchInstallation`; on restart this loads the SAME committed
   *   version instead of silently keeping the old one serving as if it were
   *   the new one.
   * - The live-stale gap — another owner's configure committed a newer head
   *   (revisions are per-installation, association rows are per owner); this
   *   process's generation still holds the old publication.
   *
   * Enabled installations converge even with no local generation (cold start). The comparison target is the installation's
   * EFFECTIVE revision — the association row is itself one of the things
   * being converged, never the authority. The effective revision's ASSET
   * must be supplied by the caller (`assetOf`; the lifecycle surface passes
   * the durable byte store, 0156): when the bytes cannot be supplied —
   * including revisions sealed before that store existed — the action is an
   * explicit 'unavailable', never a fabricated remount. The
   * convergence writes (association upsert, closure pin, effective marker,
   * switch, retire) are individually idempotent: a crash mid-reconcile is
   * completed by the next pass. A convergence that cannot complete reports
   * 'failed' with the sanitized reason retained.
   */
  async reconcileInstallations(input: {
    readonly assetOf: (installationId: string) => Promise<string | undefined>;
  }): Promise<
    readonly {
      readonly installationId: string;
      readonly action: 'current' | 'switched' | 'unavailable' | 'failed';
      readonly reason?: string;
    }[]
  > {
    const bootstrap = this.options.bootstrap;
    await this.heartbeatOwner();
    const stale = await this.options.pool.query<{
      installation_id: string;
      owner_id: string;
      generation_id: string | null;
      tenant_id: string;
    }>(
      `UPDATE plugin_instance_associations a SET state='stale'
       FROM plugin_installations i WHERE i.id=a.installation_id AND a.state IN ('active','retiring')
         AND a.owner_id<>$1 AND a.updated_at < now() - ($2::bigint * interval '1 millisecond')
         AND NOT EXISTS (SELECT 1 FROM plugin_harness_owners h WHERE h.owner_id=a.owner_id
           AND h.owner_fence=a.owner_fence AND h.heartbeat_at >= now() - ($2::bigint * interval '1 millisecond'))
       RETURNING a.installation_id,a.owner_id,a.generation_id,i.tenant_id`,
      [this.options.ownerId, this.claimTtlMs]
    );
    for (const association of stale.rows)
      await this.gate.recordCleanupTask({
        ownerId: association.owner_id,
        resourceKey: `generation:${association.generation_id ?? 'unknown'}`,
        stage: 'release',
        lastError: 'Owner heartbeat expired; release requires confirmation',
        tenantId: association.tenant_id,
        installationId: association.installation_id
      });
    const rows = await this.options.pool.query<{
      id: string;
      tenant_id: string;
      desired_state: string;
    }>(
      `SELECT i.id, i.tenant_id, i.desired_state FROM plugin_installations i
       JOIN plugin_packages p ON p.id=i.package_id AND p.tenant_id=i.tenant_id
       WHERE p.source_namespace NOT IN ('agent-plugins', 'keeco-manifest')`
    );
    const results: {
      installationId: string;
      action: 'current' | 'switched' | 'unavailable' | 'failed';
      reason?: string;
    }[] = [];
    for (const row of rows.rows) {
      const running = bootstrap.installationGeneration(row.id);
      try {
        if (row.desired_state !== 'enabled') {
          const report = await bootstrap.releaseInstallation(row.id);
          if (report && !report.released) {
            await this.gate.recordCleanupTask({
              ownerId: this.options.ownerId,
              resourceKey: `generation:${running?.id ?? row.id}`,
              stage: 'release',
              lastError: report.errors.join('; '),
              tenantId: row.tenant_id,
              installationId: row.id
            });
            throw new Error(report.errors.join('; '));
          }
          await this.options.pool.query(
            "UPDATE plugin_instance_associations SET state='released',updated_at=now() WHERE installation_id=$1 AND owner_id=$2 AND state IN ('active','retiring')",
            [row.id, this.options.ownerId]
          );
          results.push({ installationId: row.id, action: 'current' });
          continue;
        }
        const effective = await this.effectiveRevisionOf(row.id);
        if (!effective) {
          results.push({
            installationId: row.id,
            action: 'unavailable',
            reason: 'no effective revision is committed for this installation'
          });
          continue;
        }
        const asset = await input.assetOf(row.id);
        if (asset === undefined || hashOf(asset) !== effective.asset_digest) {
          results.push({
            installationId: row.id,
            action: 'unavailable',
            reason: `the effective revision ${effective.revision}'s configuration asset could not be supplied`
          });
          continue;
        }
        const { installation, closure, graph, compiled, revision, resolver } =
          await this.loadClosure({ tenantId: row.tenant_id, installationId: row.id }, asset);
        const publicationId = derivePublicationId(installation, closure, revision.revisionId);
        if (running?.publicationId === publicationId) {
          // Already serving the committed head; converge this owner's stale
          // association row (another owner's configure may have moved the
          // revision while our generation was already correct).
          await this.recordRecoveredAssociation(
            installation,
            publicationId,
            running.id,
            revision.revisionId
          );
          results.push({ installationId: row.id, action: 'current' });
          continue;
        }
        // Same candidate discipline as configure: prepare without touching
        // the serving generation, commit the durable facts, then switch and
        // retire. The candidate key embeds the revision so a crashed pass's
        // half-prepared candidate is REUSED (same publication = idempotent),
        // not duplicated.
        const priorAssociation = await this.loadInstanceAssociation(row.id);
        const candidateId = `reconcile:${effective.revision}`;
        const candidate = await bootstrap.mountCandidate({
          role: this.options.role,
          publicationId,
          installationId: row.id,
          candidateId,
          entries: compiled.entries,
          ...(compiled.bundleContracts
            ? { spec: { bundleContracts: compiled.bundleContracts } }
            : {}),
          moduleResolver: resolver,
          ownerId: this.options.ownerId
        });
        await this.options.packageStore.pinClosure(publicationId, graph);
        try {
          await this.recordRecoveredAssociation(
            installation,
            publicationId,
            candidate.id,
            revision.revisionId
          );
        } catch (error) {
          await bootstrap.releaseGeneration(candidate.id);
          throw error;
        }
        const { previousGenerationId } = bootstrap.switchInstallation(row.id, candidateId, {
          publicationId
        });
        if (previousGenerationId !== undefined) {
          const report = await bootstrap.releaseGeneration(previousGenerationId);
          if (report && !report.released)
            await this.gate.recordCleanupTask({
              ownerId: this.options.ownerId,
              resourceKey: `generation:${previousGenerationId}`,
              stage: 'release',
              lastError: report.errors.join('; '),
              tenantId: installation.tenantId,
              installationId: installation.id
            });
        }
        if (
          priorAssociation &&
          priorAssociation.generation_id !== candidate.id &&
          priorAssociation.generation_id !== previousGenerationId
        )
          await this.retireGeneration(priorAssociation.generation_id, installation);
        results.push({ installationId: row.id, action: 'switched' });
      } catch (error) {
        results.push({ installationId: row.id, action: 'failed', reason: sanitizeReason(error) });
      }
    }
    return results;
  }

  /** The installation's currently effective revision row, newest first. */
  private async effectiveRevisionOf(
    installationId: string
  ): Promise<{ readonly revision: string; readonly asset_digest: string } | undefined> {
    const result = await this.options.pool.query<{ revision: string; asset_digest: string }>(
      `SELECT revision, asset_digest FROM plugin_configuration_revisions
       WHERE installation_id = $1 AND effective_at IS NOT NULL
       ORDER BY effective_at DESC LIMIT 1`,
      [installationId]
    );
    return result.rows[0];
  }

  /**
   * Enable an installation: verify the locked closure, seal the
   * configuration revision, mount + activate a generation on this role's
   * host, and record the instance association. Failure at any phase leaves
   * the original operation recoverable — never a half-admitted generation.
   *
   * R05: the configuration asset is resolved BEFORE the operation begins, so
   * the idempotency key binds the exact sealed configuration — a retry with
   * a different asset under the same key is a different intent and refuses.
   * The generation mounts under the installation's own key and releases
   * through the installation-scoped port.
   */
  async enable(request: InstallationLifecycleRequest): Promise<ManagementOutcome> {
    // Without an inline asset the durable store supplies the operator's last
    // saved configuration (B02/P12: revisions alone persist only a digest); a
    // never-configured installation legitimately seals the empty overlay.
    const asset =
      request.configurationAsset ??
      (this.options.configurationAssetReader !== undefined
        ? await this.options.configurationAssetReader(request.installationId)
        : await this.readConfigurationAsset(request.installationId, 'desired'));
    // Fail closed when resolution yields no bytes: nothing can be hashed or
    // compiled into a closure, so refuse instead of sealing an empty asset.
    if (asset === undefined)
      throw new HarnessOperationError({
        code: HarnessErrorCode.configInvalid,
        phase: 'validate',
        installationId: request.installationId,
        reason: 'configuration asset resolution produced no bytes for the desired revision',
        retryable: false
      });
    const management: ManagementRequest = {
      ...(request.actorId ? { actorId: request.actorId } : {}),
      installationId: request.installationId,
      kind: 'enable',
      expectedControlVersion: request.expectedControlVersion,
      idempotencyKey: request.idempotencyKey,
      configurationAssetHash: hashOf(asset)
    };
    return this.coordinator.run(management, async (context) => {
      await context.enter('validate');
      const { installation, closure, graph, compiled, revision, resolver } = await this.loadClosure(
        request,
        asset,
        context.controlVersion
      );
      if (installation.desiredState === 'uninstalled')
        return rejected(context.operationId, 'installation is uninstalled');
      const publicationId = derivePublicationId(installation, closure, revision.revisionId);
      const bootstrap = this.options.bootstrap;
      const serving = bootstrap.installationGeneration(request.installationId);
      const outcome: ManagementOutcome = {
        kind: 'applied',
        operationId: context.operationId,
        effectiveVersion: publicationId,
        effectivePublicationId: publicationId
      };
      if (serving?.publicationId === publicationId) {
        await context.commit(
          outcome,
          this.activation(installation, publicationId, serving.id, revision.revisionId)
        );
        return outcome;
      }
      await context.enter('prepare');
      const candidateId = context.operationId;
      const candidate = await bootstrap.mountCandidate({
        role: this.options.role,
        publicationId,
        installationId: request.installationId,
        candidateId,
        entries: compiled.entries,
        ...(compiled.bundleContracts
          ? { spec: { bundleContracts: compiled.bundleContracts } }
          : {}),
        moduleResolver: resolver,
        ownerId: this.options.ownerId
      });
      context.acquire(`candidate:${candidate.id}`, async () => {
        const report = await bootstrap.releaseGeneration(candidate.id);
        if (report && !report.released)
          await this.gate.recordCleanupTask({
            ownerId: this.options.ownerId,
            resourceKey: `generation:${candidate.id}`,
            stage: 'release',
            lastError: report.errors.join('; '),
            tenantId: installation.tenantId,
            installationId: installation.id
          });
      });
      await this.options.packageStore.pinClosure(publicationId, graph);
      await context.enter('commit');
      await context.commit(
        outcome,
        this.activation(installation, publicationId, candidate.id, revision.revisionId)
      );
      const { previousGenerationId } = bootstrap.switchInstallation(
        request.installationId,
        candidateId,
        { publicationId }
      );
      await this.retireGeneration(previousGenerationId, installation);
      return outcome;
    });
  }

  /** Preserve installation identity while atomically publishing a new locked package closure. */
  async changeVersion(
    request: InstallationLifecycleRequest & {
      targetPackageId?: string;
      rollbackVersionId?: string;
    }
  ): Promise<ManagementOutcome> {
    const current = await this.options.store.findInstallation(
      request.tenantId,
      request.installationId
    );
    if (!current || current.revokedAt) throw new Error('installation not found');
    const oldPackage = await this.options.store.findPackage(request.tenantId, current.packageId);
    const historic = request.rollbackVersionId
      ? (
          await this.options.pool.query<{
            package_id: string;
            dependency_lock: NonNullable<PluginInstallationRecord['dependencyLock']>;
            configuration_asset: string;
          }>(
            'SELECT package_id,dependency_lock,configuration_asset FROM plugin_installation_versions WHERE id=$1 AND installation_id=$2',
            [request.rollbackVersionId, current.id]
          )
        ).rows[0]
      : undefined;
    if (request.rollbackVersionId && !historic) throw new Error('rollback version not found');
    const target = await this.options.store.findPackage(
      request.tenantId,
      historic?.package_id ?? request.targetPackageId ?? ''
    );
    if (
      !target ||
      !oldPackage ||
      target.sourceNamespace !== oldPackage.sourceNamespace ||
      target.packageKey !== oldPackage.packageKey ||
      target.trust !== 'trusted' ||
      target.status !== 'available'
    )
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        reason: 'target must be an available trusted version of this package',
        retryable: false
      });
    const dependencyLock =
      historic?.dependency_lock ??
      (await lockDependencies(this.options.store, request.tenantId, target)).entries;
    const asset =
      request.configurationAsset ??
      historic?.configuration_asset ??
      (await this.readConfigurationAsset(current.id, 'effective')) ??
      '[]';
    return this.coordinator.run(
      {
        installationId: current.id,
        kind: 'upgrade',
        expectedControlVersion: request.expectedControlVersion,
        idempotencyKey: request.idempotencyKey,
        targetVersion: `${target.id}:${request.rollbackVersionId ?? 'upgrade'}`,
        configurationAssetHash: hashOf(asset)
      },
      async (context) => {
        await context.enter('validate');
        const { installation, graph, compiled, revision, resolver, closure } =
          await this.loadClosure(request, asset, context.controlVersion, 'candidate', {
            packageId: target.id,
            dependencyLock
          });
        if (resolver.restartRequiredModules().length)
          return rejected(
            context.operationId,
            'native-addon package version replacement requires an offline deployment'
          );
        const publicationId = derivePublicationId(installation, closure, revision.revisionId);
        await context.enter('prepare');
        const bootstrap = this.options.bootstrap;
        const candidate = await bootstrap.mountCandidate({
          role: this.options.role,
          installationId: current.id,
          candidateId: context.operationId,
          publicationId,
          entries: compiled.entries,
          ...(compiled.bundleContracts
            ? { spec: { bundleContracts: compiled.bundleContracts } }
            : {}),
          moduleResolver: resolver,
          ownerId: this.options.ownerId
        });
        let committed = false;
        context.acquire(`candidate:${candidate.id}`, async () => {
          if (!committed) await this.retireGeneration(candidate.id, installation);
        });
        await this.options.packageStore.pinClosure(publicationId, graph);
        await context.enter('commit');
        const outcome: ManagementOutcome = {
          kind: 'applied',
          operationId: context.operationId,
          effectiveVersion: target.version,
          effectivePublicationId: publicationId
        };
        const active = current.desiredState === 'enabled';
        const activation = this.activation(
          installation,
          publicationId,
          candidate.id,
          revision.revisionId
        );
        await context.commit(outcome, {
          ...(active
            ? activation
            : { desiredState: 'disabled' as const, revisionId: revision.revisionId }),
          packageChange: {
            fromPackageId: current.packageId,
            toPackageId: target.id,
            dependencyLock
          }
        });
        committed = true;
        if (active) {
          const switched = bootstrap.switchInstallation(current.id, context.operationId, {
            publicationId
          });
          await this.retireGeneration(switched.previousGenerationId, installation);
        } else await this.retireGeneration(candidate.id, installation);
        return outcome;
      }
    );
  }

  /**
   * Configure (R06.4, P07/F05): change the sealed configuration asset under
   * the full operation discipline with an EXPLICIT change classification.
   *
   * - No live generation on this process: the desired/validated revision
   *   stands and the outcome is `pending` — effective is NEVER marked
   *   without a real admission (enable owns first admission). The old code
   *   path that labeled this "applied" with an effective marker is the F05
   *   defect this replaces.
   * - Restart-required: the durable restart-required outcome with running
   *   and pending versions recorded — never a pretended hot swap.
   * - Same publication already serving: markers converge, no remount.
   * - Every publication-changing configuration, including volatile fields,
   *   uses a new immutable candidate. Existing leases keep their old snapshot.
   * - Roster/capability change: the candidate discipline — prepare the
   *   candidate under its own key while the old generation KEEPS SERVING,
   *   durably commit (association + pinned closure + effective revision +
   *   control-version CAS), and only then switch the live slot and retire
   *   the displaced generation. A failure before the commit recycles only
   *   the candidate; a failed RETIRE after the commit is a cleanup task and
   *   the applied outcome stands (a committed switch is never rolled back).
   */
  async configure(request: InstallationLifecycleRequest): Promise<ManagementOutcome> {
    if (request.configurationAsset === undefined)
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        installationId: request.installationId,
        reason: 'configure requires the new configuration asset',
        retryable: false
      });
    const asset = request.configurationAsset;
    const management: ManagementRequest = {
      ...(request.actorId ? { actorId: request.actorId } : {}),
      installationId: request.installationId,
      kind: 'configure',
      expectedControlVersion: request.expectedControlVersion,
      idempotencyKey: request.idempotencyKey,
      configurationAssetHash: hashOf(asset)
    };
    return this.coordinator.run(management, async (context) => {
      await context.enter('validate');
      const bootstrap = this.options.bootstrap;
      const association = await this.loadInstanceAssociation(request.installationId);
      const running = bootstrap.installationGeneration(request.installationId);
      const { installation, closure, graph, compiled, revision, resolver } = await this.loadClosure(
        request,
        asset,
        context.controlVersion
      );
      if (installation.desiredState === 'uninstalled')
        return rejected(context.operationId, 'installation is uninstalled');
      // R07.5: a restart requirement comes from the closure's own native
      // addon facts — never fabricated from a config diff alone.
      const restartModules = resolver.restartRequiredModules();
      const classification = classifyConfigChange(
        classifyInstallationChange(running?.mountedEntries(), compiled.entries, restartModules)
      );
      const pendingPublicationId = derivePublicationId(installation, closure, revision.revisionId);
      // F05: without a live generation (or without this owner's association
      // row) nothing on this process runs the new configuration — the
      // revision stays desired/validated and the outcome reports pending.
      // effective_at is untouched: only a real admission (enable, the
      // candidate commit below, or reconcile convergence) marks it.
      if (!running || !association) return { kind: 'pending', operationId: context.operationId };
      if (classification.kind === 'restart-required') {
        // Desired revision is already persisted (desired_at, validated_at);
        // the running generation keeps serving the OLD effective revision.
        return {
          kind: 'restart-required',
          operationId: context.operationId,
          runningVersion: association.publication_id,
          runningPublicationId: association.publication_id,
          pendingVersion: pendingPublicationId,
          reason: restartModules.length
            ? `${classification.reason}: ${restartModules.join(', ')}`
            : classification.reason
        };
      }
      if (
        association.publication_id === pendingPublicationId &&
        running.publicationId === pendingPublicationId
      ) {
        // Exactly this publication already serves: converge the markers
        // (idempotent replay after a crashed-but-committed operation) and
        // never remount for a no-op.
        const outcome: ManagementOutcome = {
          kind: 'applied',
          operationId: context.operationId,
          effectiveVersion: pendingPublicationId,
          effectivePublicationId: pendingPublicationId
        };
        await context.commit(
          outcome,
          this.activation(installation, pendingPublicationId, running.id, revision.revisionId)
        );
        return outcome;
      }
      // Publication-affecting config changes need an immutable generation,
      // including Loader-volatile fields: old leases retain old behavior.

      // candidate-generation: prepare the candidate WITHOUT touching the
      // serving generation, commit durably, then switch and retire.
      await context.enter('prepare');
      const candidateId = context.operationId;
      const candidate = await bootstrap.mountCandidate({
        role: this.options.role,
        publicationId: pendingPublicationId,
        installationId: request.installationId,
        candidateId,
        entries: compiled.entries,
        ...(compiled.bundleContracts
          ? { spec: { bundleContracts: compiled.bundleContracts } }
          : {}),
        moduleResolver: resolver,
        ownerId: this.options.ownerId
      });
      // The candidate recycles on failure — but ONLY before the commit.
      // After switchInstallation the candidate IS the live generation, and
      // a late body failure must not release what now serves.
      let committed = false;
      context.acquire(`candidate:${request.installationId}:${candidateId}`, async () => {
        if (committed) return;
        const report = await bootstrap.releaseGeneration(candidate.id);
        if (report && !report.released)
          await this.gate.recordCleanupTask({
            ownerId: this.options.ownerId,
            resourceKey: `generation:${candidate.id}`,
            stage: 'release',
            lastError: report.errors.join('; '),
            tenantId: installation.tenantId,
            installationId: installation.id
          });
      });
      await context.enter('commit');
      await this.options.packageStore.pinClosure(pendingPublicationId, graph);
      const outcome: ManagementOutcome = {
        kind: 'applied',
        operationId: context.operationId,
        effectiveVersion: pendingPublicationId,
        effectivePublicationId: pendingPublicationId
      };
      await context.commit(
        outcome,
        this.activation(installation, pendingPublicationId, candidate.id, revision.revisionId)
      );
      committed = true;
      const { previousGenerationId } = bootstrap.switchInstallation(
        request.installationId,
        candidateId,
        { publicationId: pendingPublicationId }
      );
      await this.retireGeneration(previousGenerationId, installation);
      return outcome;
    });
  }

  /**
   * Disable an installation: drain and release its generation through the
   * installation-scoped port, and clear the instance association ONLY on
   * confirmed release. Unsettled external effects stay visible — a release
   * that cannot confirm becomes a cleanup task while disable intent remains committed,
   * never "cleared and forgotten" (I-08, I-09, R05).
   */
  async disable(request: InstallationLifecycleRequest): Promise<ManagementOutcome> {
    const management: ManagementRequest = {
      ...(request.actorId ? { actorId: request.actorId } : {}),
      installationId: request.installationId,
      kind: 'disable',
      expectedControlVersion: request.expectedControlVersion,
      idempotencyKey: request.idempotencyKey
    };
    return this.coordinator.run(management, async (context) => {
      await context.enter('validate');
      const association = await this.loadInstanceAssociation(request.installationId);
      if (!association && !this.options.bootstrap.installationGeneration(request.installationId)) {
        // Nothing ran here; the durable desired state still follows the
        // intent (R06) — without touching the control version we hold.
        const outcome: ManagementOutcome = {
          kind: 'applied',
          operationId: context.operationId,
          effectiveVersion: '(none)',
          effectivePublicationId: '(none)'
        };
        await context.commit(outcome, { desiredState: 'disabled' });
        return outcome;
      }
      const outcome: ManagementOutcome = {
        kind: 'applied',
        operationId: context.operationId,
        effectiveVersion: '(released)',
        effectivePublicationId: '(released)'
      };
      await context.enter('drain');
      await context.commit(outcome, { desiredState: 'disabled' });
      // R05: drain + release + pointer clear in one installation-scoped call.
      // `null` means this process holds no generation under the
      // installation's key (already released, or another owner's mount) —
      // the association row this owner holds is stale either way.
      const report = await this.options.bootstrap.releaseInstallation(request.installationId, {
        deadlineMs: 10_000
      });
      if (report && !report.released) {
        // R10.2: disable resolves its cleanup tenancy from the durable
        // installation row — this flow loads no installation record up front.
        const cleanupTenancy = await this.cleanupTenancyOf(request.installationId);
        await this.gate.recordCleanupTask({
          ownerId: this.options.ownerId,
          resourceKey: `installation:${request.installationId}`,
          stage: 'release',
          lastError: report.errors.join('; '),
          tenantId: cleanupTenancy.tenantId,
          installationId: request.installationId
        });
        throw new HarnessOperationError({
          code: HarnessErrorCode.recoveryManual,
          phase: 'release',
          installationId: request.installationId,
          reason: `generation release did not confirm: ${
            report.errors.join('; ') || 'unknown release failure'
          }`,
          retryable: true
        });
      }
      await this.clearInstanceAssociation(request.installationId);
      return outcome;
    });
  }

  /**
   * Load an installation's locked closure and compile its native profile
   * (R06). The dependency lock is the frozen resolution — the closure is
   * rebuilt from it, never re-resolved against "latest" (B02, V14/V16). Each
   * closure package contributes its declared layer (native `dsh.bundle.patch`
   * files, or a strictly-converted legacy composition), the installation's
   * own asset overlays it as an expression-refused patch document, and the
   * whole stack composes through `compileNativeProfile` — the SAME compiler
   * output the Loader later mounts, so a user-submitted configuration is
   * traceable from this call to the generation's entry list and to the
   * persisted revision row. The configuration asset arrives as a parameter —
   * it was resolved before the operation began so the intent digest already
   * binds it (R05).
   */
  private async loadClosure(
    scope: { readonly tenantId: string; readonly installationId: string },
    asset: string,
    expectedControlVersion?: number,
    persist: boolean | 'candidate' = true,
    packageOverride?: Pick<PluginInstallationRecord, 'packageId' | 'dependencyLock'>
  ): Promise<{
    installation: PluginInstallationRecord;
    closure: PackageDescriptor[];
    graph: readonly PackageDescriptor[];
    compiled: CompiledProfile;
    revision: ConfigurationRevisionRecord;
    resolver: ModuleResolver;
  }> {
    let installation = await this.options.store.findInstallation(
      scope.tenantId,
      scope.installationId
    );
    if (!installation)
      throw new HarnessOperationError({
        code: HarnessErrorCode.packageNotFound,
        phase: 'validate',
        installationId: scope.installationId,
        reason: 'installation record not found',
        retryable: false
      });
    if (packageOverride) installation = { ...installation, ...packageOverride };
    const lock = installation.dependencyLock ?? [];
    const root = await this.options.store.findPackage(scope.tenantId, installation.packageId);
    if (!root)
      throw new HarnessOperationError({
        code: HarnessErrorCode.packageNotFound,
        phase: 'validate',
        installationId: installation.id,
        reason: 'installed package record not found',
        retryable: false
      });
    const packages: PluginPackageRecord[] = [root];
    const coordinates = new Map([[`${root.sourceNamespace}/${root.packageKey}`, root]]);
    for (const pinned of lock) {
      const resolved =
        (await this.options.store.findPackage(scope.tenantId, pinned.packageId)) ??
        (await this.options.store.findPackageVersion(
          scope.tenantId,
          pinned.sourceNamespace,
          pinned.packageKey,
          pinned.version
        ));
      if (
        !resolved ||
        resolved.digest !== pinned.digest ||
        resolved.sourceNamespace !== pinned.sourceNamespace ||
        resolved.packageKey !== pinned.packageKey ||
        resolved.version !== pinned.version
      )
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'validate',
          installationId: installation.id,
          reason: `locked package ${pinned.packageKey}@${pinned.version} is missing or its digest moved`,
          retryable: false
        });
      // lockDependencies includes the root in its post-order lock. Verify it,
      // then load each coordinate exactly once instead of duplicating entries.
      const coordinate = `${resolved.sourceNamespace}/${resolved.packageKey}`;
      const prior = coordinates.get(coordinate);
      if (prior) {
        if (
          prior.id !== resolved.id ||
          prior.version !== resolved.version ||
          prior.digest !== resolved.digest
        )
          throw new HarnessOperationError({
            code: HarnessErrorCode.dependencyConflict,
            phase: 'validate',
            installationId: installation.id,
            reason: 'package coordinate has conflicting locked identities',
            retryable: false
          });
        continue;
      }
      coordinates.set(coordinate, resolved);
      packages.push(resolved);
    }
    // Content presence is part of validation: compilation judges module
    // resolvability, so the resolver must hold the real installed closure.
    // R07.2: content locates by its SEALED full identity (name, version,
    // tree digest) — the import digest in `record.digest` is a different
    // domain and never addresses content.
    const tenant = await this.options.pool.query(
      "SELECT 1 FROM identity_tenants WHERE id=$1 AND status='active' AND kind NOT IN ('personal','team')",
      [installation.tenantId]
    );
    if (tenant.rowCount !== 1)
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        installationId: installation.id,
        reason: 'This tenant cannot host in-process plugins',
        retryable: false
      });
    const resolver = new ModuleResolver({
      mode: this.mode,
      packageStore: this.options.packageStore
    });
    const closure: PackageDescriptor[] = [];
    for (const record of packages) {
      if (record.trust !== 'trusted' || record.status !== 'available')
        throw new HarnessOperationError({
          code: HarnessErrorCode.policyRejected,
          phase: 'validate',
          installationId: installation.id,
          reason: `native in-process modules must be available and explicitly trusted: ${record.sourceNamespace}/${record.packageKey}`,
          retryable: false
        });
      const descriptor: PackageDescriptor = {
        name:
          record.sourceNamespace === 'keeco' ? `@keeco/${record.packageKey}` : record.packageKey,
        version: record.version,
        source: record.trust === 'trusted' ? ('builtin' as const) : ('approved-archive' as const),
        contentDigest: '',
        dependencies: Object.fromEntries(
          record.dependencies
            .filter((dependency) => dependency.version !== undefined)
            .map((dependency) => [dependency.packageKey, dependency.version!])
        )
      };
      const manifest = record.manifest as BundlePackageManifest;
      const withManifest: PackageDescriptor = { ...descriptor, manifest };
      let contentDir: string | undefined;
      let tree: PackageDescriptor;
      if (record.contentDigest !== undefined) {
        const sealed: PackageDescriptor = { ...withManifest, contentDigest: record.contentDigest };
        if (await this.options.packageStore.hasContent(sealed)) {
          contentDir = this.options.packageStore.contentDir(sealed);
          tree = sealed;
        } else {
          throw new HarnessOperationError({
            code: HarnessErrorCode.dependencyMissing,
            phase: 'validate',
            installationId: installation.id,
            reason: `package ${withManifest.name}@${withManifest.version} sealed content ${record.contentDigest.slice(0, 12)} is not installed; the pinned bytes are gone`,
            retryable: false
          });
        }
      } else {
        throw new HarnessOperationError({
          code: HarnessErrorCode.dependencyMissing,
          phase: 'validate',
          installationId: installation.id,
          reason: `package ${withManifest.name}@${withManifest.version} has no sealed content identity`,
          retryable: false
        });
      }
      closure.push(tree);
      await resolver.addPackage(tree, contentDir);
    }
    // R07.1: expand to the FULL dependency graph — every graph-level
    // transitive edge must resolve to installed content (bundled nested
    // copies stay nested); missing edges refuse before the candidate is
    // visible, never completed from environment node_modules.
    const graph = await buildClosure(this.options.packageStore, closure);
    const platformNames = new Set(closure.map((member) => member.name));
    for (const member of graph) {
      const approval = await this.options.pool.query(
        'SELECT 1 FROM plugin_trusted_content WHERE name=$1 AND version=$2 AND content_digest=$3',
        [member.name, member.version, member.contentDigest]
      );
      if (approval.rowCount !== 1)
        throw new HarnessOperationError({
          code: HarnessErrorCode.policyRejected,
          phase: 'validate',
          installationId: installation.id,
          reason: 'Package content is not in the first-party digest whitelist',
          retryable: false
        });
      if (platformNames.has(member.name)) continue;
      await resolver.addPackage(member, this.options.packageStore.contentDir(member));
    }
    const sealedRoot = closure[0]!;
    const layers: ProfileLayer[] = await loadPackageProfileLayers(
      { descriptor: sealedRoot, directory: this.options.packageStore.contentDir(sealedRoot) },
      graph.map((descriptor) => ({
        descriptor,
        directory: this.options.packageStore.contentDir(descriptor)
      })),
      this.policy
    );
    if (asset.trim() !== '') {
      // The installation's own overlay is user-submitted: `!!js` expressions
      // are refused at parse time (C02.7), never silently dropped.
      const parsed = parseBundlePatch(asset, `installation ${installation.id}`, false);
      if (parsed.declaration)
        throw Error('An installation overlay cannot publish a Bundle contract');
      layers.push({
        origin: { kind: 'installation', installationId: installation.id },
        expressionsApproved: false,
        patches: parsed.patches,
        assetDigest: hashOf(asset)
      });
    }
    const compiled = await compileNativeProfile(layers, {
      policy: this.policy,
      resolveModule: (entry) => resolver.canResolve(entry.name),
      assignRole: () => this.options.role,
      requiredRoles: [this.options.role]
    });
    const errors = compiled.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    if (errors.length)
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        installationId: installation.id,
        reason: `profile compilation failed: ${errors
          .map((diagnostic) =>
            sanitizeReason(
              `${diagnostic.code}: ${diagnostic.message}${
                diagnostic.entryId !== undefined ? ` (entry ${diagnostic.entryId})` : ''
              }`
            )
          )
          .join('; ')}`,
        retryable: false
      });
    const revision = configurationRevision(compiled.identity, hashOf(asset));
    // B02/P12: seal the bytes beside the digest BEFORE the revision row
    // exists — a revision must never reference bytes the store does not
    // hold, while orphaned bytes under an unreferenced digest are inert.
    if (persist) await this.sealConfigurationAsset(installation.id, revision.assetDigest, asset);
    // Recovery only reads the committed revision; it cannot create a new
    // desired intent. Management saves desired/validated under the same
    // installation version lock that activation uses after preparation.
    if (persist && expectedControlVersion !== undefined) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const head = await client.query<{ control_version: number }>(
          'SELECT control_version FROM plugin_installations WHERE id = $1 FOR UPDATE',
          [installation.id]
        );
        if (Number(head.rows[0]?.control_version) !== expectedControlVersion)
          throw new HarnessOperationError({
            code: HarnessErrorCode.controlVersionConflict,
            phase: 'validate',
            installationId: installation.id,
            reason: 'installation changed before desired configuration save',
            retryable: false
          });
        await client.query(
          `INSERT INTO plugin_configuration_revisions
          (id,installation_id,revision,asset_digest,layer_identities,compiler_version,desired_at,validated_at)
          VALUES ($1,$2,$3,$4,$5::jsonb,$6,CASE WHEN $7 THEN now() ELSE NULL END,now()) ON CONFLICT (installation_id,revision) DO NOTHING`,
          [
            revision.revisionId,
            installation.id,
            revision.revisionId,
            revision.assetDigest,
            JSON.stringify(revision.layerIdentities),
            revision.compilerVersion,
            persist !== 'candidate'
          ]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
    return { installation, closure, graph, compiled, revision, resolver };
  }

  /** Compile exactly the enable/configure profile without saving or mounting it. */
  async validateConfiguration(scope: { tenantId: string; installationId: string }, asset: string) {
    try {
      const { compiled, revision } = await this.loadClosure(scope, asset, undefined, false);
      return {
        revision: revision.revisionId,
        entries: compiled.entries.map((entry) => ({ id: entry.id, name: entry.name }))
      };
    } catch (error) {
      if (error instanceof HarnessOperationError) throw error;
      throw new HarnessOperationError({
        code: HarnessErrorCode.configInvalid,
        phase: 'validate',
        installationId: scope.installationId,
        reason:
          'Native profile validation failed; check YAML patch syntax and the package declarations.',
        retryable: false
      });
    }
  }

  /**
   * B02/P12: seal one configuration revision's bytes beside its digest
   * (0156). Immutability is by digest — a rewrite under an already-sealed
   * digest with different bytes is a configInvalid refusal, never a silent
   * swap of what a recorded revision refers to.
   */
  private async sealConfigurationAsset(
    installationId: string,
    assetDigest: string,
    content: string
  ): Promise<void> {
    await this.options.pool.query(
      `INSERT INTO plugin_configuration_assets (installation_id, asset_digest, content, byte_length)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (installation_id, asset_digest) DO NOTHING`,
      [installationId, assetDigest, content, Buffer.byteLength(content, 'utf8')]
    );
    const sealed = await this.options.pool.query<{ content: string }>(
      'SELECT content FROM plugin_configuration_assets WHERE installation_id = $1 AND asset_digest = $2',
      [installationId, assetDigest]
    );
    if (sealed.rows[0]?.content !== content)
      throw new HarnessOperationError({
        code: HarnessErrorCode.configInvalid,
        phase: 'validate',
        installationId,
        reason: `configuration asset digest ${assetDigest.slice(0, 12)} is already sealed with different bytes`,
        retryable: false
      });
  }

  /**
   * B02/P12: read an installation's sealed configuration-asset bytes from the
   * durable store (0156).
   *
   * - `desired` (explicit enable resolution): the newest desired
   *   revision's asset — the operator's last saved configuration. An
   *   installation never configured seals the empty overlay ('').
   * - `effective` (startup reconcile): the committed revision's asset;
   *   undefined when no revision is effective.
   *
   * Bytes missing under a recorded digest (revisions sealed before 0156)
   * surface as an explicit configInvalid refusal — the alternative, sealing
   * a different configuration under that digest, would silently replace the
   * recorded one.
   */
  async readConfigurationAsset(
    installationId: string,
    preference: 'desired' | 'effective' = 'desired'
  ): Promise<string | undefined> {
    const revision =
      preference === 'effective'
        ? await this.options.pool.query<{ asset_digest: string }>(
            `SELECT asset_digest FROM plugin_configuration_revisions
             WHERE installation_id = $1 AND effective_at IS NOT NULL
             ORDER BY effective_at DESC LIMIT 1`,
            [installationId]
          )
        : await this.options.pool.query<{ asset_digest: string }>(
            `SELECT asset_digest FROM plugin_configuration_revisions
             WHERE installation_id = $1 AND desired_at IS NOT NULL
             ORDER BY desired_at DESC LIMIT 1`,
            [installationId]
          );
    const digest = revision.rows[0]?.asset_digest;
    if (digest === undefined) return preference === 'desired' ? '' : undefined;
    const asset = await this.options.pool.query<{ content: string }>(
      'SELECT content FROM plugin_configuration_assets WHERE installation_id = $1 AND asset_digest = $2',
      [installationId, digest]
    );
    const content = asset.rows[0]?.content;
    if (content === undefined || hashOf(content) !== digest)
      throw new HarnessOperationError({
        code: HarnessErrorCode.configInvalid,
        phase: 'validate',
        installationId,
        reason: `configuration revision's asset bytes (digest ${digest.slice(0, 12)}) are not available; re-submit the configuration instead of resealing under the recorded digest`,
        retryable: false
      });
    return content;
  }

  /**
   * Describe the immutable activation committed by the control gate.
   * Revision, publication and association become effective in one transaction.
   */
  private activation(
    installation: PluginInstallationRecord,
    publicationId: string,
    generationId: string,
    revisionId: string
  ) {
    return {
      desiredState: 'enabled' as const,
      revisionId,
      instance: {
        publicationId,
        generationId,
        role: this.options.role,
        ownerId: this.options.ownerId,
        ownerFence: this.options.fence,
        scopeDescription: `${installation.scopeKind}:${installation.scopeId ?? installation.tenantId}`
      }
    };
  }

  private async retireGeneration(
    generationId: string | undefined,
    installation: PluginInstallationRecord
  ): Promise<void> {
    if (!generationId) return;
    try {
      const report = await this.options.bootstrap.releaseGeneration(generationId);
      if (!report || report.released) return;
      throw new Error(report.errors.join('; '));
    } catch (error) {
      await this.gate.recordCleanupTask({
        ownerId: this.options.ownerId,
        resourceKey: `generation:${generationId}`,
        stage: 'release',
        lastError: sanitizeReason(error),
        tenantId: installation.tenantId,
        installationId: installation.id
      });
    }
  }

  /** Recovery may associate only the still-current committed head. It never
   * promotes desired or modifies effective_at. Serialize with management. */
  private async recordRecoveredAssociation(
    installation: PluginInstallationRecord,
    publicationId: string,
    generationId: string,
    revisionId: string
  ): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const head = await client.query<{ desired_state: string }>(
        'SELECT desired_state FROM plugin_installations WHERE id = $1 FOR UPDATE',
        [installation.id]
      );
      const revision = await client.query(
        `SELECT id FROM plugin_configuration_revisions
        WHERE installation_id = $1 AND id = $2 AND effective_at IS NOT NULL`,
        [installation.id, revisionId]
      );
      if (head.rows[0]?.desired_state !== 'enabled' || revision.rowCount !== 1)
        throw new Error('committed installation head changed during recovery');
      await client.query(
        `UPDATE plugin_instance_associations SET state = 'retiring', updated_at = now()
        WHERE installation_id = $1 AND owner_id = $2 AND state = 'active'`,
        [installation.id, this.options.ownerId]
      );
      await client.query(
        `INSERT INTO plugin_instance_associations
        (id,installation_id,publication_id,entry_id,role,owner_id,owner_fence,scope_description,generation_id,state,effective_version)
        VALUES ($1,$2,$3,'(installation)',$4,$5,$6,$7,$8,'active',(SELECT effective_version FROM plugin_installations WHERE id=$2))
        ON CONFLICT (installation_id,publication_id,entry_id,owner_id) DO UPDATE SET
          generation_id = $8, owner_fence = $6, state = 'active', effective_version=EXCLUDED.effective_version, updated_at = now()`,
        [
          randomUUID(),
          installation.id,
          publicationId,
          this.options.role,
          this.options.ownerId,
          this.options.fence,
          `${installation.scopeKind}:${installation.scopeId ?? installation.tenantId}`,
          generationId
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Trusted cleanup tenancy (R10.2): the durable installation row is the
   * ONLY association source for a cleanup task's tenant — never the
   * resource_key string. A row that no longer exists records NULL tenant
   * (platform scope), invisible to tenant queries (fail-closed).
   */
  private async cleanupTenancyOf(installationId: string): Promise<{ tenantId: string | null }> {
    const row = await this.options.pool.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM plugin_installations WHERE id = $1',
      [installationId]
    );
    return { tenantId: row.rows[0]?.tenant_id ?? null };
  }

  private async loadInstanceAssociation(
    installationId: string
  ): Promise<{ publication_id: string; generation_id: string } | undefined> {
    const result = await this.options.pool.query<{ publication_id: string; generation_id: string }>(
      `SELECT publication_id, generation_id FROM plugin_instance_associations
       WHERE installation_id = $1 AND owner_id = $2 AND state = 'active'
       ORDER BY updated_at DESC LIMIT 1`,
      [installationId, this.options.ownerId]
    );
    return result.rows[0];
  }

  private async clearInstanceAssociation(installationId: string): Promise<void> {
    await this.options.pool.query(
      `UPDATE plugin_instance_associations SET state = 'released', updated_at = now()
       WHERE installation_id = $1 AND owner_id = $2`,
      [installationId, this.options.ownerId]
    );
  }
}

function rejected(operationId: string, reason: string): ManagementOutcome {
  return {
    kind: 'rejected',
    operationId,
    fact: {
      code: HarnessErrorCode.policyRejected,
      phase: 'validate',
      operationId,
      reason,
      retryable: false
    }
  };
}

/**
 * Build an in-memory archive reader for
 * {@link HarnessInstallationService.installPackageContent}: the import path
 * hands over the exact entry list it holds (extracted from the market's
 * stored archive), and the package store applies its traversal/symlink/size
 * defenses against it. Files must be relative normalized paths; directories
 * may be omitted (parents are created per file).
 */
export function archiveFromEntries(
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[]
): ArchiveReader {
  return {
    entries: (async function* (): AsyncIterable<ArchiveEntry> {
      for (const file of files) {
        yield { path: file.path, kind: 'file', size: file.bytes.byteLength, bytes: file.bytes };
      }
    })()
  };
}

function derivePublicationId(
  installation: PluginInstallationRecord,
  closure: readonly PackageDescriptor[],
  configRevisionId: string
): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        installationId: installation.id,
        packages: closure.map((descriptor) => ({
          name: descriptor.name,
          version: descriptor.version,
          digest: descriptor.contentDigest
        })),
        configRevisionId
      })
    )
    .digest('hex');
  return `sha256:${digest}`;
}

/**
 * R06.4/R07.5: derive the `classifyConfigChange` inputs by diffing the
 * running generation's LIVE entry list (P07: `mountedEntries()` — the
 * mount-time roster with in-place config updates overlaid) against the
 * newly compiled one. Roster changes — added, removed, renamed, or
 * re-disabled entries — alter the capability contract; an identical roster
 * with different config is a candidate in-place change (volatile or
 * ordinary — the Loader's own update channel decides the mechanism).
 * `modulesRequireRestart` comes only from the resolver's native-addon
 * facts; `replacesCode` stays false until code replacement is
 * distinguishable from config (recorded limitation).
 */
function classifyInstallationChange(
  runningEntries: readonly HarnessEntrySnapshot[] | undefined,
  compiled: readonly HarnessEntrySnapshot[],
  restartModules: readonly string[]
): {
  readonly affectsCapabilityContract: boolean;
  readonly replacesCode: boolean;
  readonly modulesRequireRestart: boolean;
  readonly volatileOnly: boolean;
} {
  const current = runningEntries;
  if (current === undefined)
    return {
      affectsCapabilityContract: true,
      replacesCode: false,
      modulesRequireRestart: restartModules.length > 0,
      volatileOnly: false
    };
  const prior = new Map(current.map((entry) => [entry.id, entry]));
  let rosterChanged = current.length !== compiled.length;
  let configChanged = false;
  if (!rosterChanged) {
    for (const entry of compiled) {
      const before = prior.get(entry.id);
      if (
        before === undefined ||
        before.name !== entry.name ||
        (before.disabled ?? null) !== (entry.disabled ?? null)
      ) {
        rosterChanged = true;
        break;
      }
      // Expression nodes are plain `{__jsExpr}` objects — a structural
      // comparison is sufficient for classification (the revision identity
      // digest does the precise work).
      if (stableJson(before.config) !== stableJson(entry.config)) configChanged = true;
    }
  }
  return {
    affectsCapabilityContract: rosterChanged,
    replacesCode: false,
    modulesRequireRestart: restartModules.length > 0,
    volatileOnly: !rosterChanged && configChanged
  };
}

/** Deterministic serialization for the config diff above (sorted keys). */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The Loader entry shape this port passes through and diffs (R06): the
 * Loader's own `EntryOptions`, re-exported through `@keeco/harness` (the
 * compiler's `compiled.entries` and the bootstrap's mount/generation types
 * are exactly this type — a widened structural `inject?: unknown` no longer
 * assigns to `EntryOptions.inject` under `exactOptionalPropertyTypes`).
 */
export type HarnessEntrySnapshot = EntryOptions;

/** Structural bootstrap surface this port needs (avoids an execution-plane dependency). */
export interface HarnessBootstrapPort {
  readonly ownerId: string;
  readonly activeGeneration: { readonly id: string; readonly publicationId: string } | undefined;
  mount(request: {
    readonly role: 'api' | 'worker' | 'cli' | 'acp';
    readonly publicationId: string;
    /** R05: mounts under the installation's own key; omitted = process default. */
    readonly installationId?: string;
    readonly entries: readonly HarnessEntrySnapshot[];
    readonly moduleResolver: ModuleResolver;
    readonly ownerId: string;
  }): Promise<unknown>;
  /**
   * R06: the live generation one installation holds on this process, for
   * change classification (configure). Undefined when it holds none.
   * P07: the generation surface carries the in-place update channel —
   * `mountedEntries()` is the live roster (mount-time spec with in-place
   * config updates overlaid) that classification must diff against, and
   * `updateEntryConfig` is the REAL Loader update pass-through (the Loader
   * itself classifies volatile versus fiber-restart).
   */
  installationGeneration(installationId: string):
    | {
        readonly id: string;
        readonly publicationId: string;
        readonly spec: { readonly entries: readonly HarnessEntrySnapshot[] };
        mountedEntries(): readonly HarnessEntrySnapshot[];
        updateEntryConfig(entryId: string, config: unknown): Promise<void>;
      }
    | undefined;
  /**
   * P07: prepare and activate a candidate generation under its own resource
   * key (`candidate:<installation>:<candidateId>`) — the serving generation
   * keeps serving while the candidate prepares. Idempotent for the same
   * publication; refuses a different publication under the same key.
   */
  mountCandidate(request: {
    readonly role: 'api' | 'worker' | 'cli' | 'acp';
    readonly publicationId: string;
    readonly installationId: string;
    readonly candidateId: string;
    readonly entries: readonly HarnessEntrySnapshot[];
    readonly moduleResolver: ModuleResolver;
    readonly spec?: Pick<CompiledProfile, 'bundleContracts'>;
    readonly ownerId: string;
  }): Promise<{ readonly id: string; readonly publicationId: string }>;
  /**
   * P07: move one installation's live slot to its prepared candidate after
   * the durable commit. The displaced generation is retired (kept for its
   * in-flight work) until `releaseGeneration` drains and releases it.
   */
  switchInstallation(
    installationId: string,
    candidateId: string,
    committed: { readonly publicationId: string }
  ): { readonly previousGenerationId: string | undefined };
  /**
   * P07: drain + release one generation by id (a retired predecessor, or one
   * still held under its map key). Null when this process holds no such
   * generation; a failed release keeps it reachable, never cleared silently.
   */
  releaseGeneration(
    generationId: string,
    options?: { readonly deadlineMs?: number }
  ): Promise<{ readonly released: boolean; readonly errors: readonly string[] } | null>;
  /**
   * R05: drain + release one installation's generation and clear the
   * bootstrap's pointer on confirmed release. Null when this process holds
   * no generation under the installation's key.
   */
  releaseInstallation(
    installationId: string,
    options?: { readonly deadlineMs?: number }
  ): Promise<{ readonly released: boolean; readonly errors: readonly string[] } | null>;
  acquire(request: {
    readonly publicationId: string;
    readonly bindingId: string;
    readonly kind: 'tool' | 'model' | 'agent' | 'background';
    readonly generationId?: string;
  }): Promise<unknown>;
}
