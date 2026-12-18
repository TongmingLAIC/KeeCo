import {
  emptyStandardState,
  StandardPluginError,
  type StandardState,
  type StandardPluginStore
} from './standard-types.js';
import type { InstallationPatch, PluginPlatformStore } from './port.js';
import {
  PluginPlatformError,
  type PluginInstallationRecord,
  type PluginPackageRecord
} from './types.js';

function cloneInstallation(record: PluginInstallationRecord): PluginInstallationRecord {
  return {
    ...record,
    ...(record.dependencyLock
      ? { dependencyLock: record.dependencyLock.map((entry) => ({ ...entry })) }
      : {})
  };
}

function applyPatch(
  record: PluginInstallationRecord,
  patch: InstallationPatch
): PluginInstallationRecord {
  return {
    ...record,
    desiredState: patch.desiredState ?? record.desiredState,
    observedState: patch.observedState ?? record.observedState,
    activatedAt: patch.activatedAt === undefined ? record.activatedAt : patch.activatedAt,
    revokedAt: patch.revokedAt === undefined ? record.revokedAt : patch.revokedAt,
    revokeReason: patch.revokeReason === undefined ? record.revokeReason : patch.revokeReason,
    lastError: patch.lastError === undefined ? record.lastError : patch.lastError,
    controlVersion: record.controlVersion + 1,
    updatedAt: patch.updatedAt
  };
}

/**
 * In-memory store: tests and single-process development. The contract suite
 * runs identically against the PostgreSQL store — including CAS semantics.
 */
export class InMemoryPluginPlatformStore implements PluginPlatformStore, StandardPluginStore {
  readonly standardDurability = 'memory' as const;
  async ownerOf(tenantId: string) {
    return { kind: 'enterprise' as const, id: tenantId };
  }
  private readonly standard = new Map<string, StandardState>();
  private readonly standardTransitionLocks = new Set<string>();
  async activeStandardInstallations(
    limit: number,
    after?: { tenantId: string; installationId: string },
    packageKeys?: readonly string[]
  ) {
    return [...this.installations.values()]
      .filter(
        (row) =>
          row.desiredState === 'enabled' &&
          ['active', 'partially_active'].includes(row.observedState) &&
          (!packageKeys || packageKeys.includes(this.packages.get(row.packageId)?.packageKey ?? ''))
      )
      .map((row) => ({ tenantId: row.tenantId, installationId: row.id }))
      .filter(
        (row) =>
          !after ||
          row.tenantId > after.tenantId ||
          (row.tenantId === after.tenantId && row.installationId > after.installationId)
      )
      .sort(
        (a, b) =>
          a.tenantId.localeCompare(b.tenantId) || a.installationId.localeCompare(b.installationId)
      )
      .slice(0, limit);
  }
  async pendingStandardTransitions(
    limit: number,
    after?: { tenantId: string; installationId: string }
  ): Promise<{ tenantId: string; installationId: string }[]> {
    const rows = [...this.standard.entries()]
      .flatMap(([tenantId, state]) =>
        state.controls
          .filter((row) => ['activating', 'activation_failed', 'releasing'].includes(row.phase))
          .map((row) => ({ tenantId, installationId: row.installationId }))
      )
      .sort((a, b) =>
        a.tenantId === b.tenantId
          ? a.installationId.localeCompare(b.installationId)
          : a.tenantId.localeCompare(b.tenantId)
      );
    if (!after) return rows.slice(0, limit);
    const later = rows.filter(
      (row) =>
        row.tenantId > after.tenantId ||
        (row.tenantId === after.tenantId && row.installationId > after.installationId)
    );
    return (later.length ? later : rows).slice(0, limit);
  }
  async withStandardTransitionLock<T>(
    tenantId: string,
    installationId: string,
    run: () => Promise<T>
  ): Promise<T> {
    const key = `${tenantId}\0${installationId}`;
    if (this.standardTransitionLocks.has(key))
      throw new StandardPluginError('operation_pending', 'Transition is owned by another process');
    this.standardTransitionLocks.add(key);
    try {
      return await run();
    } finally {
      this.standardTransitionLocks.delete(key);
    }
  }
  async readStandard<T>(tenantId: string, read: (state: StandardState) => T): Promise<T> {
    return read(this.standardSnapshot(tenantId));
  }
  async transactStandard<T>(tenantId: string, mutate: (state: StandardState) => T): Promise<T> {
    // No awaits: clone, callback and commit form one synchronous atomic section.
    const state = this.standardSnapshot(tenantId);
    const result = mutate(state);
    const output = structuredClone(result);
    const committed = structuredClone(state);
    for (const row of committed.installations) {
      const collision = [...this.installations.values()].find(
        (old) =>
          old.tenantId === tenantId &&
          old.idempotencyKey === row.idempotencyKey &&
          old.id !== row.id
      );
      if (collision) throw new Error('Installation idempotency collision');
    }
    for (const row of committed.packages) this.packages.set(row.id, row);
    for (const row of committed.installations) this.installations.set(row.id, row);
    this.standard.set(tenantId, committed);
    return output;
  }
  private standardSnapshot(tenantId: string): StandardState {
    const state = structuredClone(this.standard.get(tenantId) ?? emptyStandardState());
    state.packages = structuredClone(
      [...this.packages.values()].filter(
        (row) =>
          row.tenantId === tenantId &&
          ['agent-plugins', 'bundle', 'keeco-manifest'].includes(row.sourceNamespace)
      )
    );
    state.installations = structuredClone(
      [...this.installations.values()].filter(
        (row) => row.tenantId === tenantId && state.packages.some((pkg) => pkg.id === row.packageId)
      )
    );
    return state;
  }
  private readonly packages = new Map<string, PluginPackageRecord>();
  private readonly installations = new Map<string, PluginInstallationRecord>();

  async insertPackage(record: PluginPackageRecord): Promise<void> {
    this.packages.set(record.id, { ...record });
  }

  async sealContentDigest(
    tenantId: string,
    packageId: string,
    contentDigest: string
  ): Promise<void> {
    const record = this.packages.get(packageId);
    if (!record || record.tenantId !== tenantId)
      throw new PluginPlatformError(
        'plugin_not_found',
        `plugin package ${packageId} not found for content sealing`
      );
    this.packages.set(packageId, { ...record, contentDigest });
  }

  async findPackage(tenantId: string, id: string): Promise<PluginPackageRecord | undefined> {
    const record = this.packages.get(id);
    return record && record.tenantId === tenantId ? { ...record } : undefined;
  }

  async findPackageVersion(
    tenantId: string,
    sourceNamespace: string,
    packageKey: string,
    version: string
  ): Promise<PluginPackageRecord | undefined> {
    return [...this.packages.values()].find(
      (pkg) =>
        pkg.tenantId === tenantId &&
        pkg.sourceNamespace === sourceNamespace &&
        pkg.packageKey === packageKey &&
        pkg.version === version
    );
  }

  async listPackages(tenantId: string): Promise<PluginPackageRecord[]> {
    return [...this.packages.values()]
      .filter((pkg) => pkg.tenantId === tenantId)
      .map((pkg) => ({ ...pkg }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async insertInstallation(record: PluginInstallationRecord): Promise<void> {
    this.installations.set(record.id, cloneInstallation(record));
  }

  async findInstallation(
    tenantId: string,
    id: string
  ): Promise<PluginInstallationRecord | undefined> {
    const record = this.installations.get(id);
    return record && record.tenantId === tenantId ? cloneInstallation(record) : undefined;
  }

  async findInstallationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<PluginInstallationRecord | undefined> {
    const record = [...this.installations.values()].find(
      (entry) => entry.tenantId === tenantId && entry.idempotencyKey === idempotencyKey
    );
    return record ? cloneInstallation(record) : undefined;
  }

  async updateInstallation(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    patch: InstallationPatch
  ): Promise<boolean> {
    const record = this.installations.get(id);
    if (!record || record.tenantId !== tenantId) return false;
    if (record.controlVersion !== expectedControlVersion) return false; // CAS
    this.installations.set(id, applyPatch(record, patch));
    return true;
  }

  async reserveEnable(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string
  ): Promise<boolean> {
    const installation = this.installations.get(id);
    if (!installation || installation.tenantId !== tenantId) return false;
    if (installation.controlVersion !== expectedControlVersion) return false;
    for (const entry of installation.dependencyLock ?? []) {
      if (entry.packageId === installation.packageId) continue;
      const live = [...this.installations.values()].some(
        (candidate) =>
          candidate.tenantId === tenantId &&
          candidate.packageId === entry.packageId &&
          candidate.desiredState === 'enabled' &&
          candidate.observedState === 'active' &&
          candidate.revokedAt === null &&
          (candidate.scopeKind === 'tenant' ||
            (candidate.scopeKind === installation.scopeKind &&
              candidate.scopeId === installation.scopeId))
      );
      if (!live)
        throw new PluginPlatformError(
          'plugin_dependency_missing',
          `dependency ${entry.sourceNamespace}/${entry.packageKey}@${entry.version} is not active in this scope`
        );
    }
    this.installations.set(
      id,
      applyPatch(installation, {
        desiredState: 'enabled',
        observedState: 'activating',
        activatedAt: null,
        lastError: null,
        updatedAt
      })
    );
    return true;
  }

  async reserveRelease(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string,
    desiredState?: 'disabled' | 'uninstalled',
    revokeReason?: string | null
  ): Promise<boolean> {
    const installation = this.installations.get(id);
    if (!installation || installation.tenantId !== tenantId) return false;
    if (installation.controlVersion !== expectedControlVersion) return false;
    const dependencyPackage = this.packages.get(installation.packageId);
    if (!dependencyPackage) return false;
    for (const candidate of this.installations.values()) {
      if (
        candidate.tenantId !== tenantId ||
        candidate.id === id ||
        candidate.desiredState !== 'enabled' ||
        !['activating', 'active', 'releasing', 'failed'].includes(candidate.observedState) ||
        candidate.revokedAt !== null ||
        (installation.scopeKind !== 'tenant' &&
          (candidate.scopeKind !== installation.scopeKind ||
            candidate.scopeId !== installation.scopeId))
      )
        continue;
      const pkg = this.packages.get(candidate.packageId);
      const pinned = candidate.dependencyLock?.some(
        (entry) => entry.packageId === installation.packageId && entry.packageId !== pkg?.id
      );
      const legacy =
        !candidate.dependencyLock?.length &&
        pkg?.dependencies.some(
          (declared) =>
            declared.sourceNamespace === dependencyPackage.sourceNamespace &&
            declared.packageKey === dependencyPackage.packageKey &&
            (declared.version === undefined || declared.version === dependencyPackage.version)
        );
      if (pinned || legacy)
        throw new PluginPlatformError(
          'plugin_dependency_conflict',
          `plugin ${pkg?.sourceNamespace}/${pkg?.packageKey} requires this installation`
        );
    }
    this.installations.set(
      id,
      applyPatch(installation, {
        observedState: 'releasing',
        ...(desiredState ? { desiredState, revokeReason: revokeReason ?? null } : {}),
        updatedAt
      })
    );
    return true;
  }

  async listInstallations(tenantId: string): Promise<PluginInstallationRecord[]> {
    return [...this.installations.values()]
      .filter((entry) => entry.tenantId === tenantId)
      .map(cloneInstallation)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
}
