import { newEntityId } from '@keeco/ids';
import {
  PluginActivationCleanupError,
  type PluginActivationHandle,
  type PluginActivator
} from './activation.js';
import { lockDependencies } from './dependencies.js';
import { assertCompatiblePeers } from './peers.js';
import type { PluginPlatformStore } from './port.js';
import type { PluginOwnerClaim, PluginOwnerStatus, PluginOwnerStore } from './owners.js';
import { PluginPlatformError, assertValidDigest, assertValidVersion } from './types.js';
import type {
  PluginDependency,
  PluginInstallationRecord,
  PluginPackageRecord,
  PluginScopeKind,
  PluginTrust
} from './types.js';

/**
 * Plugin lifecycle service (P10 batch 1). Synchronous transitions on durable
 * rows — the legacy runtime sagas (staged executions, leases, fences) arrive
 * with P07/P13; what must already hold here:
 * - import never executes anything (metadata rows only);
 * - every mutation is control_version CAS (legacy expectedControlVersion);
 * - install is idempotent per (tenant, idempotencyKey) — replay returns the
 *   first record unchanged;
 * - only 'trusted' packages activate in-process (Cordis assembly is batch 3);
 *   untrusted packages are import-only until P07 isolated hosting lands;
 * - uninstall tombstones; audit rows are never deleted;
 * - cross-tenant reads/writes fail closed (all queries are tenant-scoped).
 */

export interface RegisterPackageInput {
  readonly tenantId: string;
  readonly sourceNamespace: string;
  readonly packageKey: string;
  readonly version: string;
  readonly digest: string;
  readonly kind: string;
  readonly trust?: PluginTrust;
  readonly manifest?: Record<string, unknown>;
  readonly dependencies?: PluginDependency[];
}

export interface InstallInput {
  readonly tenantId: string;
  readonly packageId: string;
  readonly scopeKind: PluginScopeKind;
  readonly scopeId?: string | null;
  readonly idempotencyKey: string;
}

export interface InstallResult {
  readonly installation: PluginInstallationRecord;
  /** True when the idempotency key replayed an earlier install. */
  readonly replayed: boolean;
}

export interface PluginPlatformServiceOptions {
  /**
   * Execution assembly for trusted packages. Without an activator, packages
   * may be imported and installed but can never report active. Activation
   * failures roll the row to 'failed'; release must be confirmed by its owner.
   */
  readonly activator?: PluginActivator | null;
  readonly hostVersions?: Readonly<Record<string, string>>;
  readonly now?: () => Date;
  readonly ownerStore?: PluginOwnerStore;
  readonly ownerId?: string;
  readonly ownerLeaseTtlMs?: number;
}

export class PluginPlatformService {
  private readonly store: PluginPlatformStore;
  private readonly activator: PluginActivator | null;
  private readonly now: () => Date;
  private readonly hostVersions: Readonly<Record<string, string>>;
  private readonly ownerStore: PluginOwnerStore | null;
  private readonly ownerId: string | null;
  private readonly ownerLeaseTtlMs: number;
  private readonly ownerClaims = new Map<string, PluginOwnerClaim>();
  private readonly readyOwners = new Set<string>();
  /** Live activation handles, process-local by definition (in-process assembly). */
  private readonly handles = new Map<string, PluginActivationHandle>();
  private readonly releaseJobs = new Map<string, Promise<void>>();
  private readonly pendingTransitions = new Set<Promise<void>>();
  private stopping = false;
  private closing: Promise<void> | null = null;

  private withLifecycleAdmission<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopping)
      return Promise.reject(
        new PluginPlatformError('plugin_invalid_state', 'plugin lifecycle is stopping')
      );
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.pendingTransitions.add(pending);
    return Promise.resolve()
      .then(operation)
      .finally(() => {
        this.pendingTransitions.delete(pending);
        finish();
      });
  }

  private compatibleDependencyScope(
    dependent: PluginInstallationRecord,
    dependency: PluginInstallationRecord
  ): boolean {
    return (
      dependency.scopeKind === 'tenant' ||
      (dependency.scopeKind === dependent.scopeKind && dependency.scopeId === dependent.scopeId)
    );
  }

  private async assertNoActiveDependents(
    tenantId: string,
    dependency: PluginInstallationRecord
  ): Promise<void> {
    const dependencyPackage = await this.requirePackage(tenantId, dependency.packageId);
    for (const candidate of await this.store.listInstallations(tenantId)) {
      if (
        candidate.id === dependency.id ||
        candidate.desiredState !== 'enabled' ||
        candidate.observedState !== 'active' ||
        candidate.revokedAt !== null ||
        !this.compatibleDependencyScope(candidate, dependency)
      )
        continue;
      const pkg = await this.requirePackage(tenantId, candidate.packageId);
      const usesPinnedPackage = candidate.dependencyLock?.some(
        (entry) => entry.packageId === dependencyPackage.id && entry.packageId !== pkg.id
      );
      const usesLegacyDeclaration =
        !candidate.dependencyLock?.length &&
        pkg.dependencies.some(
          (declared) =>
            declared.sourceNamespace === dependencyPackage.sourceNamespace &&
            declared.packageKey === dependencyPackage.packageKey &&
            (declared.version === undefined || declared.version === dependencyPackage.version)
        );
      if (usesPinnedPackage || usesLegacyDeclaration)
        throw new PluginPlatformError(
          'plugin_dependency_conflict',
          `active plugin ${pkg.sourceNamespace}/${pkg.packageKey}@${pkg.version} requires this installation`
        );
    }
  }

  private async assertPinnedDependenciesReady(
    tenantId: string,
    installation: PluginInstallationRecord,
    pkg: PluginPackageRecord
  ): Promise<void> {
    const lock = installation.dependencyLock;
    if (!lock?.length)
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'installation has no pinned dependency closure'
      );
    const root = lock.at(-1);
    if (root?.packageId !== pkg.id || root.version !== pkg.version || root.digest !== pkg.digest)
      throw new PluginPlatformError('plugin_invalid_state', 'installation dependency lock drifted');
    const installations = await this.store.listInstallations(tenantId);
    for (const entry of lock) {
      const pinned = await this.requirePackage(tenantId, entry.packageId);
      if (
        pinned.sourceNamespace !== entry.sourceNamespace ||
        pinned.packageKey !== entry.packageKey ||
        pinned.version !== entry.version ||
        pinned.digest !== entry.digest
      )
        throw new PluginPlatformError('plugin_invalid_state', 'pinned dependency package drifted');
      if (pinned.status !== 'available')
        throw new PluginPlatformError('plugin_withdrawn', 'pinned dependency was withdrawn');
      if (entry.packageId === pkg.id) continue;
      const live = installations.find(
        (candidate) =>
          candidate.packageId === entry.packageId &&
          candidate.desiredState === 'enabled' &&
          candidate.observedState === 'active' &&
          candidate.revokedAt === null &&
          this.isReadyForUse(candidate.id) &&
          this.compatibleDependencyScope(installation, candidate)
      );
      if (!live)
        throw new PluginPlatformError(
          'plugin_dependency_missing',
          `dependency ${entry.sourceNamespace}/${entry.packageKey}@${entry.version} is not active in this scope`
        );
    }
  }

  constructor(store: PluginPlatformStore, options: PluginPlatformServiceOptions = {}) {
    this.store = store;
    this.activator = options.activator ?? null;
    this.now = options.now ?? (() => new Date());
    this.hostVersions = options.hostVersions ?? {};
    this.ownerStore = options.ownerStore ?? null;
    this.ownerId = options.ownerId ?? null;
    this.ownerLeaseTtlMs = options.ownerLeaseTtlMs ?? 60_000;
    if (this.ownerStore && !this.ownerId)
      throw new Error('Plugin owner store requires an owner ID');
  }

  private async claimOwner(tenantId: string, id: string): Promise<void> {
    if (!this.ownerStore || !this.ownerId) return;
    const claim = await this.ownerStore.claim(
      tenantId,
      id,
      this.ownerId,
      this.now(),
      this.ownerLeaseTtlMs
    );
    this.ownerClaims.set(id, claim);
  }

  private async markOwnerReady(id: string): Promise<void> {
    const claim = this.ownerClaims.get(id);
    if (!this.ownerStore || !claim) return;
    if (!(await this.ownerStore.ready(claim, this.now())))
      throw new PluginPlatformError('plugin_invalid_state', 'plugin owner readiness was rejected');
    if (this.ownerClaims.get(id)?.fence !== claim.fence || !this.handles.has(id))
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'plugin owner was released during preparation'
      );
    this.readyOwners.add(id);
  }

  private async acknowledgeReleased(id: string): Promise<void> {
    const claim = this.ownerClaims.get(id);
    if (!claim || !this.ownerStore) return;
    if (!(await this.ownerStore.released(claim, this.now())))
      throw new PluginPlatformError('plugin_release_failed', 'plugin owner receipt was rejected');
    this.ownerClaims.delete(id);
    this.readyOwners.delete(id);
  }

  private disposeOwned(id: string): Promise<void> {
    const pending = this.releaseJobs.get(id);
    if (pending) return pending;
    const work = (async () => {
      this.readyOwners.delete(id);
      const handle = this.handles.get(id);
      if (handle) {
        await handle.release();
        this.handles.delete(id);
      }
      await this.acknowledgeReleased(id);
    })();
    this.releaseJobs.set(id, work);
    void work.then(
      () => {
        this.releaseJobs.delete(id);
      },
      () => {
        this.releaseJobs.delete(id);
      }
    );
    return work;
  }

  async renewOwners(): Promise<void> {
    if (!this.ownerStore) return;
    for (const claim of this.ownerClaims.values()) {
      const now = this.now();
      const renewed = await this.ownerStore.renew(claim, now, this.ownerLeaseTtlMs);
      if (this.ownerClaims.get(claim.installationId) !== claim) continue;
      if (!renewed)
        throw new PluginPlatformError('plugin_invalid_state', 'plugin owner lease was lost');
      this.ownerClaims.set(claim.installationId, {
        ...claim,
        leaseExpiresAt: new Date(now.getTime() + this.ownerLeaseTtlMs)
      });
    }
  }

  async reconcileReleases(): Promise<void> {
    if (!this.ownerStore || !this.ownerId) return;
    for (const claim of await this.ownerStore.releaseTargets(this.ownerId)) {
      const handle = this.handles.get(claim.installationId);
      if (!handle) {
        if (this.ownerClaims.has(claim.installationId))
          await this.disposeOwned(claim.installationId);
        continue;
      }
      try {
        await this.disposeOwned(claim.installationId);
      } catch (error) {
        if (this.handles.has(claim.installationId)) await this.ownerStore.failed(claim);
        throw error;
      }
    }
    await this.ownerStore.finalizeReady(100, this.now());
  }

  /** A persisted active row alone does not prove this process owns its resources. */
  isOwnedActive(id: string): boolean {
    return this.handles.has(id);
  }

  /** New work requires a ready owner with a live lease and open admission. */
  isReadyForUse(id: string): boolean {
    if (!this.isOwnedActive(id) || this.stopping) return false;
    if (!this.ownerStore) return true;
    const claim = this.ownerClaims.get(id);
    return !!claim && this.readyOwners.has(id) && claim.leaseExpiresAt > this.now();
  }

  /** Release dependents before their pinned dependencies; stop if one still owns resources. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    const closing = (async () => {
      await Promise.all(this.pendingTransitions);
      const failed: unknown[] = [];
      // A dependent can only acquire after its dependency is live, so reverse
      // acquisition order is the local process's dependency-safe shutdown order.
      for (const [id] of [...this.handles].reverse()) {
        try {
          await this.disposeOwned(id);
        } catch (error) {
          failed.push(error);
          // Its dependency closure must remain mounted while this owner may
          // still be using it. Do not claim a safe drain after a failed release.
          break;
        }
      }
      for (const id of this.ownerClaims.keys()) {
        if (this.handles.has(id)) continue;
        try {
          await this.disposeOwned(id);
        } catch (error) {
          failed.push(error);
        }
      }
      if (failed.length) throw new AggregateError(failed, 'Plugin scopes were not fully released');
    })();
    this.closing = closing;
    void closing.catch(() => {
      if (this.closing === closing) this.closing = null;
    });
    return closing;
  }

  /** Reassemble a previously active installation after process restart. */
  async resumeActive(tenantId: string, id: string): Promise<PluginInstallationRecord> {
    return this.withLifecycleAdmission(() => this.resumeActiveOwned(tenantId, id));
  }

  private async resumeActiveOwned(tenantId: string, id: string): Promise<PluginInstallationRecord> {
    const installation = await this.requireInstallation(tenantId, id);
    if (
      installation.desiredState !== 'enabled' ||
      installation.observedState !== 'active' ||
      installation.revokedAt !== null
    ) {
      throw new PluginPlatformError('plugin_invalid_state', 'installation is not active');
    }
    if (this.handles.has(id)) {
      if (!this.isReadyForUse(id))
        throw new PluginPlatformError('plugin_invalid_state', 'plugin owner is not ready');
      return installation;
    }
    const pkg = await this.requirePackage(tenantId, installation.packageId);
    try {
      assertCompatiblePeers(pkg, this.hostVersions);
      if (pkg.trust !== 'trusted' || pkg.status !== 'available' || !this.activator)
        throw new Error('active installation cannot be reassembled in this process');
      await this.assertPinnedDependenciesReady(tenantId, installation, pkg);
      await this.claimOwner(tenantId, id);
      this.handles.set(id, await this.activator.activate(pkg, installation));
      const current = await this.requireInstallation(tenantId, id);
      if (
        current.controlVersion !== installation.controlVersion ||
        current.desiredState !== 'enabled' ||
        current.observedState !== 'active' ||
        current.revokedAt !== null
      )
        this.throwConflict(id, installation.controlVersion);
      await this.markOwnerReady(id);
      return current;
    } catch (error) {
      if (error instanceof PluginActivationCleanupError) this.handles.set(id, error.handle);
      const acquired = this.handles.get(id);
      if (acquired) {
        try {
          await this.disposeOwned(id);
        } catch {
          if (this.ownerStore) {
            const claim = this.ownerClaims.get(id);
            if (claim) await this.ownerStore.failed(claim);
            throw new PluginPlatformError(
              'plugin_release_failed',
              'reassembled plugin resources could not be released'
            );
          }
          const current = await this.requireInstallation(tenantId, id);
          await this.store.updateInstallation(tenantId, id, current.controlVersion, {
            observedState: 'failed',
            lastError: 'release_error',
            updatedAt: this.now().toISOString()
          });
          throw new PluginPlatformError(
            'plugin_release_failed',
            'reassembled plugin resources could not be released'
          );
        }
      }
      if (!acquired) await this.acknowledgeReleased(id);
      // Another process may still serve this installation. A failed local
      // resume is not evidence that the installation failed globally.
      if (this.ownerStore) {
        if (error instanceof PluginPlatformError) throw error;
        throw new PluginPlatformError(
          'plugin_activation_failed',
          'active installation could not be assembled in this process'
        );
      }
      if (error instanceof PluginPlatformError && error.code === 'plugin_control_version_conflict')
        throw error;
      const marked = await this.store.updateInstallation(
        tenantId,
        id,
        installation.controlVersion,
        {
          observedState: 'failed',
          lastError: error instanceof Error ? error.name : 'activation_error',
          updatedAt: this.now().toISOString()
        }
      );
      if (!marked) this.throwConflict(id, installation.controlVersion);
      if (error instanceof PluginPlatformError && error.code === 'plugin_peer_conflict')
        throw error;
      throw new PluginPlatformError(
        'plugin_activation_failed',
        'active installation reassembly failed; installation is marked failed'
      );
    }
  }

  /** Import metadata. No code runs, no bytes are fetched (P13 owns bytes). */
  async registerPackage(input: RegisterPackageInput): Promise<PluginPackageRecord> {
    if (['agent-plugins', 'keeco-manifest'].includes(input.sourceNamespace))
      throw new PluginPlatformError('plugin_invalid_state', 'Use the standard package service');
    assertValidDigest(input.digest);
    assertValidVersion(input.version);
    const existing = await this.store.findPackageVersion(
      input.tenantId,
      input.sourceNamespace,
      input.packageKey,
      input.version
    );
    if (existing) {
      throw new PluginPlatformError(
        'plugin_conflict',
        `package ${input.sourceNamespace}/${input.packageKey}@${input.version} already imported`
      );
    }
    const record: PluginPackageRecord = {
      id: newEntityId(),
      tenantId: input.tenantId,
      sourceNamespace: input.sourceNamespace,
      packageKey: input.packageKey,
      version: input.version,
      digest: input.digest,
      kind: input.kind,
      trust: 'untrusted',
      manifest: input.manifest ?? {},
      dependencies: input.dependencies ?? [],
      status: 'available',
      createdAt: this.now().toISOString()
    };
    await this.store.insertPackage(record);
    return record;
  }

  async listPackages(tenantId: string): Promise<PluginPackageRecord[]> {
    return this.store.listPackages(tenantId);
  }

  /**
   * Install: dependency lock (cycle/missing/conflict all block), one active
   * installation per package key per tenant, idempotent on the caller's key.
   * New installs land disabled — activation is a separate explicit step.
   */
  async install(input: InstallInput): Promise<InstallResult> {
    const replay = await this.store.findInstallationByIdempotencyKey(
      input.tenantId,
      input.idempotencyKey
    );
    if (replay) {
      await this.requireInstallation(input.tenantId, replay.id);
      return { installation: replay, replayed: true };
    }

    const pkg = await this.requirePackage(input.tenantId, input.packageId);
    assertCompatiblePeers(pkg, this.hostVersions);
    if (pkg.status === 'withdrawn') {
      throw new PluginPlatformError(
        'plugin_withdrawn',
        `package ${pkg.sourceNamespace}/${pkg.packageKey}@${pkg.version} was withdrawn`
      );
    }
    if (input.scopeKind !== 'tenant' && !input.scopeId) {
      throw new PluginPlatformError(
        'plugin_invalid_state',
        `scope ${input.scopeKind} requires a scopeId`
      );
    }
    // Dependency resolution runs before any write: a failed resolve leaves
    // no half-install behind.
    const dependencyLock = await lockDependencies(this.store, input.tenantId, pkg);

    const installations = await this.store.listInstallations(input.tenantId);
    const siblings = await Promise.all(
      installations.map(async (entry) => ({
        entry,
        pkg: await this.store.findPackage(input.tenantId, entry.packageId)
      }))
    );
    const duplicate = siblings.find(
      ({ entry, pkg: other }) =>
        other?.sourceNamespace === pkg.sourceNamespace &&
        other.packageKey === pkg.packageKey &&
        entry.observedState !== 'tombstoned'
    );
    if (duplicate) {
      throw new PluginPlatformError(
        'plugin_conflict',
        `${pkg.sourceNamespace}/${pkg.packageKey} is already installed (${duplicate.entry.id})`
      );
    }

    const now = this.now().toISOString();
    const record: PluginInstallationRecord = {
      id: newEntityId(),
      tenantId: input.tenantId,
      packageId: pkg.id,
      scopeKind: input.scopeKind,
      scopeId: input.scopeKind === 'tenant' ? null : (input.scopeId ?? null),
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      controlVersion: 1,
      idempotencyKey: input.idempotencyKey,
      dependencyLock: dependencyLock.entries,
      activatedAt: null,
      revokedAt: null,
      revokeReason: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    };
    try {
      await this.store.insertInstallation(record);
    } catch (error) {
      // Another API process may have committed the same request after our
      // preflight lookup. Replay the winner instead of reporting a conflict.
      const winner = await this.store.findInstallationByIdempotencyKey(
        input.tenantId,
        input.idempotencyKey
      );
      if (winner) return { installation: winner, replayed: true };
      throw error;
    }
    return { installation: record, replayed: false };
  }

  /**
   * Activate: trusted packages only (Cordis in-process assembly is batch 3;
   * untrusted code never runs in the API process). All resolved dependencies
   * must have a live installation. CAS on expectedControlVersion.
   */
  async enable(
    tenantId: string,
    id: string,
    expectedControlVersion: number
  ): Promise<PluginInstallationRecord> {
    return this.withLifecycleAdmission(() =>
      this.enableOwned(tenantId, id, expectedControlVersion)
    );
  }

  private async enableOwned(
    tenantId: string,
    id: string,
    expectedControlVersion: number
  ): Promise<PluginInstallationRecord> {
    const installation = await this.requireInstallation(tenantId, id);
    if (installation.observedState === 'tombstoned') {
      throw new PluginPlatformError('plugin_invalid_state', 'installation was uninstalled');
    }
    if (installation.controlVersion !== expectedControlVersion)
      this.throwConflict(id, expectedControlVersion);
    if (installation.observedState === 'activating' || installation.observedState === 'releasing')
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'installation has an unfinished transition'
      );
    if (installation.observedState === 'active') {
      if (!this.activator)
        throw new PluginPlatformError(
          'plugin_activation_failed',
          'active installation has no runtime activator'
        );
      return this.resumeActiveOwned(tenantId, id);
    }
    if (this.handles.has(id))
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'installation still owns resources from a failed transition'
      );
    const pkg = await this.requirePackage(tenantId, installation.packageId);
    assertCompatiblePeers(pkg, this.hostVersions);
    if (pkg.status !== 'available')
      throw new PluginPlatformError('plugin_withdrawn', 'package was withdrawn');
    if (pkg.trust !== 'trusted') {
      throw new PluginPlatformError(
        'plugin_untrusted_activation',
        'untrusted packages cannot activate in the API process; isolated hosting is P07 scope'
      );
    }
    if (!this.activator)
      throw new PluginPlatformError(
        'plugin_activation_failed',
        'no Cordis activator is configured; installation remains disabled'
      );
    await this.assertPinnedDependenciesReady(tenantId, installation, pkg);
    const applied = await this.store.reserveEnable(
      tenantId,
      id,
      expectedControlVersion,
      this.now().toISOString()
    );
    if (!applied) this.throwConflict(id, expectedControlVersion);
    if (this.activator) {
      try {
        await this.claimOwner(tenantId, id);
        const handle = await this.activator.activate(
          pkg,
          await this.requireInstallation(tenantId, id)
        );
        this.handles.set(id, handle);
        const ready = await this.store.updateInstallation(
          tenantId,
          id,
          expectedControlVersion + 1,
          {
            observedState: 'active',
            activatedAt: this.now().toISOString(),
            updatedAt: this.now().toISOString()
          }
        );
        if (!ready) {
          await this.disposeOwned(id);
          this.throwConflict(id, expectedControlVersion + 1);
        }
        await this.markOwnerReady(id);
      } catch (error) {
        if (error instanceof PluginActivationCleanupError) this.handles.set(id, error.handle);
        // An interrupted or failed acquisition never looks active. An owner
        // that throws after acquiring must clean up before rejecting.
        const acquired = this.handles.get(id);
        if (acquired) {
          try {
            await this.disposeOwned(id);
          } catch {
            const claim = this.ownerClaims.get(id);
            if (this.ownerStore && claim) await this.ownerStore.failed(claim);
            const current = await this.requireInstallation(tenantId, id);
            if (current.observedState === 'activating')
              await this.store.updateInstallation(tenantId, id, current.controlVersion, {
                observedState: 'failed',
                lastError: 'release_error',
                updatedAt: this.now().toISOString()
              });
            throw new PluginPlatformError(
              'plugin_release_failed',
              'plugin activation failed and acquired resources could not be released'
            );
          }
        }
        if (!acquired) await this.acknowledgeReleased(id);
        const current = await this.requireInstallation(tenantId, id);
        if (current.observedState === 'activating')
          await this.store.updateInstallation(tenantId, id, current.controlVersion, {
            observedState: 'failed',
            lastError: error instanceof Error ? error.name : 'activation_error',
            updatedAt: this.now().toISOString()
          });
        throw new PluginPlatformError(
          'plugin_activation_failed',
          'plugin assembly failed; the installation is marked failed'
        );
      }
    }
    return await this.requireInstallation(tenantId, id);
  }

  /**
   * Release the live handle BEFORE the state moves: a failed release marks
   * the row 'failed' and keeps the plugin active — never report disabled
   * while resources are still held (resource owners confirm actual cleanup).
   */
  private async releaseHandle(
    tenantId: string,
    installation: PluginInstallationRecord
  ): Promise<void> {
    const handle = this.handles.get(installation.id);
    if (!handle) {
      if (this.ownerStore) {
        await this.acknowledgeReleased(installation.id);
        return;
      }
      if (
        installation.observedState === 'active' ||
        (installation.observedState === 'failed' && installation.lastError === 'release_error')
      )
        throw new PluginPlatformError(
          'plugin_release_failed',
          'plugin resources may still be owned by another process'
        );
      return;
    }
    try {
      await this.disposeOwned(installation.id);
    } catch {
      const claim = this.ownerClaims.get(installation.id);
      if (this.ownerStore && claim) await this.ownerStore.failed(claim);
      if (this.ownerStore)
        throw new PluginPlatformError(
          'plugin_release_failed',
          'plugin owner failed to release resources'
        );
      const current = await this.requireInstallation(tenantId, installation.id);
      await this.store.updateInstallation(tenantId, installation.id, current.controlVersion, {
        observedState: 'failed',
        lastError: 'release_error',
        updatedAt: this.now().toISOString()
      });
      throw new PluginPlatformError(
        'plugin_release_failed',
        'plugin resources were not released; the installation is marked failed and stays active'
      );
    }
  }

  async disable(
    tenantId: string,
    id: string,
    expectedControlVersion: number
  ): Promise<PluginInstallationRecord> {
    return this.withLifecycleAdmission(() =>
      this.disableOwned(tenantId, id, expectedControlVersion)
    );
  }

  private async disableOwned(
    tenantId: string,
    id: string,
    expectedControlVersion: number
  ): Promise<PluginInstallationRecord> {
    const installation = await this.requireInstallation(tenantId, id);
    if (installation.observedState === 'tombstoned') {
      throw new PluginPlatformError('plugin_invalid_state', 'installation was uninstalled');
    }
    if (installation.controlVersion !== expectedControlVersion) {
      this.throwConflict(id, expectedControlVersion);
    }
    if (installation.observedState === 'activating' || installation.observedState === 'releasing')
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'installation has an unfinished transition'
      );
    if (installation.observedState === 'active' || this.handles.has(id))
      await this.assertNoActiveDependents(tenantId, installation);
    if (
      this.ownerStore &&
      (installation.observedState === 'active' ||
        this.handles.has(id) ||
        (await this.ownerStore.outstanding(id)) > 0)
    ) {
      if (
        !(await this.store.reserveRelease(
          tenantId,
          id,
          expectedControlVersion,
          this.now().toISOString(),
          'disabled'
        ))
      )
        this.throwConflict(id, expectedControlVersion);
      await this.releaseHandle(tenantId, installation);
      await this.ownerStore.finalizeReady(100, this.now());
      return this.requireInstallation(tenantId, id);
    }
    let releaseVersion = expectedControlVersion;
    if (this.activator && this.handles.has(id)) {
      const reserved = await this.store.reserveRelease(
        tenantId,
        id,
        releaseVersion,
        this.now().toISOString()
      );
      if (!reserved) this.throwConflict(id, releaseVersion);
      releaseVersion += 1;
    }
    await this.releaseHandle(tenantId, installation);
    const applied = await this.store.updateInstallation(tenantId, id, releaseVersion, {
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      activatedAt: null,
      updatedAt: this.now().toISOString()
    });
    if (!applied) this.throwConflict(id, releaseVersion);
    return this.requireInstallation(tenantId, id);
  }

  /** Uninstall tombstones the row; audit history is never deleted. */
  async uninstall(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    reason: string
  ): Promise<PluginInstallationRecord> {
    return this.withLifecycleAdmission(() =>
      this.uninstallOwned(tenantId, id, expectedControlVersion, reason)
    );
  }

  private async uninstallOwned(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    reason: string
  ): Promise<PluginInstallationRecord> {
    const installation = await this.requireInstallation(tenantId, id);
    if (installation.observedState === 'tombstoned') return installation; // idempotent
    if (installation.controlVersion !== expectedControlVersion) {
      this.throwConflict(id, expectedControlVersion);
    }
    if (installation.observedState === 'activating' || installation.observedState === 'releasing')
      throw new PluginPlatformError(
        'plugin_invalid_state',
        'installation has an unfinished transition'
      );
    if (installation.observedState === 'active' || this.handles.has(id))
      await this.assertNoActiveDependents(tenantId, installation);
    if (
      this.ownerStore &&
      (installation.observedState === 'active' ||
        this.handles.has(id) ||
        (await this.ownerStore.outstanding(id)) > 0)
    ) {
      if (
        !(await this.store.reserveRelease(
          tenantId,
          id,
          expectedControlVersion,
          this.now().toISOString(),
          'uninstalled',
          reason
        ))
      )
        this.throwConflict(id, expectedControlVersion);
      await this.releaseHandle(tenantId, installation);
      await this.ownerStore.finalizeReady(100, this.now());
      return this.requireInstallation(tenantId, id);
    }
    let releaseVersion = expectedControlVersion;
    if (this.activator && this.handles.has(id)) {
      const reserved = await this.store.reserveRelease(
        tenantId,
        id,
        releaseVersion,
        this.now().toISOString()
      );
      if (!reserved) this.throwConflict(id, releaseVersion);
      releaseVersion += 1;
    }
    await this.releaseHandle(tenantId, installation);
    const applied = await this.store.updateInstallation(tenantId, id, releaseVersion, {
      desiredState: 'uninstalled',
      observedState: 'tombstoned',
      activatedAt: null,
      revokedAt: this.now().toISOString(),
      revokeReason: reason,
      updatedAt: this.now().toISOString()
    });
    if (!applied) this.throwConflict(id, releaseVersion);
    return this.requireInstallation(tenantId, id);
  }

  async listInstallations(tenantId: string): Promise<PluginInstallationRecord[]> {
    return this.store.listInstallations(tenantId);
  }

  async ownerStatus(tenantId: string, id: string): Promise<PluginOwnerStatus> {
    await this.requireInstallation(tenantId, id);
    if (!this.ownerStore)
      throw new PluginPlatformError('plugin_invalid_state', 'plugin owner ledger is unavailable');
    return this.ownerStore.status(tenantId, id, this.now());
  }

  private async requirePackage(tenantId: string, id: string): Promise<PluginPackageRecord> {
    const pkg = await this.store.findPackage(tenantId, id);
    if (!pkg) throw new PluginPlatformError('plugin_not_found', `package ${id} not found`);
    if (['agent-plugins', 'keeco-manifest'].includes(pkg.sourceNamespace))
      throw new PluginPlatformError('plugin_invalid_state', 'Use the standard package lifecycle');
    return pkg;
  }

  private async requireInstallation(
    tenantId: string,
    id: string
  ): Promise<PluginInstallationRecord> {
    const installation = await this.store.findInstallation(tenantId, id);
    if (!installation) {
      throw new PluginPlatformError('plugin_not_found', `installation ${id} not found`);
    }
    await this.requirePackage(tenantId, installation.packageId);
    return installation;
  }

  private throwConflict(id: string, expected: number): never {
    throw new PluginPlatformError(
      'plugin_control_version_conflict',
      `installation ${id} control_version is no longer ${expected}; refetch and retry`
    );
  }
}
