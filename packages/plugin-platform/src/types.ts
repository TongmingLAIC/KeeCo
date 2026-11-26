import { valid } from 'semver';

/**
 * Plugin platform domain types (P10). Mirrors the legacy essentials:
 * - import records metadata only — importing never executes;
 * - enable/disable/uninstall ride desired/observed state with a
 *   control_version CAS on every mutation (legacy expectedControlVersion);
 * - uninstall is a tombstone: audit rows are never deleted;
 * - digests are content addresses (`sha256:` + 64 hex), 'latest' forbidden.
 */

export type PluginTrust = 'trusted' | 'untrusted';
export type PluginPackageStatus = 'available' | 'withdrawn';
export type PluginScopeKind = 'tenant' | 'workspace' | 'user';
export type PluginDesiredState = 'enabled' | 'disabled' | 'uninstalled';
export type PluginObservedState =
  | 'installed_disabled'
  | 'activating'
  | 'active'
  | 'partially_active'
  | 'releasing'
  | 'failed'
  | 'tombstoned';

/** Dependency declaration inside a package manifest (legacy DependencyRef). */
export interface PluginDependency {
  readonly sourceNamespace: string;
  readonly packageKey: string;
  /** Exact version; absent = any available version of the key. */
  readonly version?: string;
  readonly optional?: boolean;
}

export interface PluginPackageRecord {
  readonly owner?: PluginOwner;
  readonly id: string;
  readonly tenantId: string;
  readonly sourceNamespace: string;
  readonly packageKey: string;
  readonly version: string;
  readonly digest: string;
  /**
   * R07: the immutable tree digest of the package's installed bytes in the
   * harness package store — sealed at content-install time. A different
   * domain from `digest` (the import manifest identity the dependency lock
   * pins); content location uses THIS one.
   */
  readonly contentDigest?: string;
  readonly kind: string;
  readonly trust: PluginTrust;
  readonly manifest: Record<string, unknown>;
  readonly dependencies: PluginDependency[];
  readonly status: PluginPackageStatus;
  readonly createdAt: string;
}

export interface PluginInstallationRecord {
  readonly owner?: PluginOwner;
  readonly id: string;
  readonly tenantId: string;
  readonly packageId: string;
  readonly scopeKind: PluginScopeKind;
  readonly scopeId: string | null;
  readonly desiredState: PluginDesiredState;
  readonly observedState: PluginObservedState;
  readonly controlVersion: number;
  /** Effective execution pin, advanced only by successfully applied lifecycle changes. */
  readonly effectiveVersion?: number;
  readonly idempotencyKey: string;
  /** Frozen package closure resolved at installation; older rows may lack a lock. */
  readonly dependencyLock?: readonly {
    readonly packageId: string;
    readonly sourceNamespace: string;
    readonly packageKey: string;
    readonly version: string;
    readonly digest: string;
    readonly installOrder: number;
  }[];
  readonly activatedAt: string | null;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PluginPlatformErrorCode =
  | 'plugin_not_found'
  | 'plugin_conflict'
  | 'plugin_control_version_conflict'
  | 'plugin_dependency_cycle'
  | 'plugin_dependency_missing'
  | 'plugin_dependency_conflict'
  | 'plugin_peer_conflict'
  | 'plugin_untrusted_activation'
  | 'plugin_activation_failed'
  | 'plugin_release_failed'
  | 'plugin_invalid_state'
  | 'plugin_withdrawn';

export class PluginPlatformError extends Error {
  readonly code: PluginPlatformErrorCode;
  constructor(code: PluginPlatformErrorCode, message: string) {
    super(message);
    this.name = 'PluginPlatformError';
    this.code = code;
  }
}

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function assertValidDigest(digest: string): void {
  if (!DIGEST_PATTERN.test(digest)) {
    throw new PluginPlatformError(
      'plugin_conflict',
      'digest must be sha256:<64 lowercase hex>; content-addressed, never "latest"'
    );
  }
}

export function assertValidVersion(version: string): void {
  if (!/^[0-9]/.test(version) || version.trim() !== version || !valid(version)) {
    throw new PluginPlatformError(
      'plugin_conflict',
      'version must be an explicit semver; "latest" is forbidden'
    );
  }
}
import type { PluginOwner } from '@keeco/contracts';
