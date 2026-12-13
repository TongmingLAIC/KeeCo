/**
 * Role-bound installation lifecycle surface.
 *
 * One factory assembles everything an API or Worker process needs to mount
 * generations from installation records: the package store, the durable
 * control gate (per-process fence — a restart takes a NEW fence so stale
 * owners cannot advance recovered operations, §10.6.3), and the
 * installation service bound to the process's HarnessBootstrap.
 */

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PackageStore } from '@keeco/harness';
import type { HarnessBootstrap } from './bootstrap.js';
import {
  HarnessInstallationService,
  pgPluginPlatformStore,
  type PluginPlatformStore
} from '@keeco/plugin-platform';

/** Factory inputs; every entry point owns these already. */
export interface InstallationLifecycleSurfaceOptions {
  readonly pool: Pool;
  readonly bootstrap: HarnessBootstrap;
  readonly role: 'api' | 'worker' | 'cli' | 'acp';
  /** Digest-addressed content root for installed package closures. */
  readonly packageStoreRoot: string;
  /** Store override; defaults to the pool's plugin platform store. */
  readonly store?: PluginPlatformStore;
  /** Explicit owner identity; defaults to the bootstrap's owner. */
  readonly ownerId?: string;
  /** Explicit fence; defaults to a fresh per-process fence. */
  readonly fence?: string;
  readonly actor?: string;
  /** Development mode allows local-dev-sourced packages into the resolver. */
  readonly mode?: 'release' | 'development';
  /** R05: stale-heartbeat window before recovery may claim a foreign operation. */
  readonly recoveryClaimTtlMs?: number;
  /**
   * P07/B02: where an installation's committed configuration asset is read
   * back from (enable resolution and startup reconcile both need it).
   * Absent, the surface reads the durable byte store (0156) through the
   * service itself — an explicit override is for tests and alternate
   * storage, not the production path.
   */
  readonly configurationAssetReader?: (installationId: string) => Promise<string | undefined>;
}

export interface InstallationLifecycleSurface {
  readonly service: HarnessInstallationService;
  readonly packageStore: PackageStore;
  readonly store: PluginPlatformStore;
  /**
   * The configuration-asset reader this surface reconciles with. Always
   * defined: either the explicit option or the service's durable byte store
   * (B02/P12) — startup reconcile is never skipped for want of a source.
   */
  readonly configurationAssetReader: (installationId: string) => Promise<string | undefined>;
}

/**
 * Assemble the B02 surface for one process role. The fence is minted here —
 * one per process start — so any operation left unsettled by a previous
 * process is reconciled under the new fence, never silently adopted.
 */
export function createInstallationLifecycleSurface(
  options: InstallationLifecycleSurfaceOptions
): InstallationLifecycleSurface {
  const store = options.store ?? pgPluginPlatformStore(options.pool);
  const packageStore = new PackageStore(options.packageStoreRoot);
  const ownerId = options.ownerId ?? options.bootstrap.ownerId;
  const service = new HarnessInstallationService(
    {
      pool: options.pool,
      store,
      packageStore,
      bootstrap: options.bootstrap,
      ownerId,
      fence: options.fence ?? `${ownerId}:${randomUUID()}`,
      actor: options.actor ?? ownerId,
      role: options.role,
      ...(options.recoveryClaimTtlMs !== undefined
        ? { recoveryClaimTtlMs: options.recoveryClaimTtlMs }
        : {}),
      ...(options.configurationAssetReader !== undefined
        ? { configurationAssetReader: options.configurationAssetReader }
        : {})
    },
    options.mode ?? 'release'
  );
  options.bootstrap.useCleanupRecorder(async (generationId, reason) => {
    const association = await options.pool.query<{ installation_id: string; tenant_id: string }>(
      `SELECT a.installation_id,i.tenant_id FROM plugin_instance_associations a
       JOIN plugin_installations i ON i.id=a.installation_id
       WHERE a.owner_id=$1 AND a.generation_id=$2 LIMIT 1`,
      [ownerId, generationId]
    );
    await service.gate.recordCleanupTask({
      ownerId,
      resourceKey: `generation:${generationId}`,
      stage: 'drain',
      lastError: reason,
      tenantId: association.rows[0]?.tenant_id ?? null,
      installationId: association.rows[0]?.installation_id ?? null
    });
  });
  return {
    service,
    packageStore,
    store,
    // B02/P12: reconcile converges from the durable byte store by default —
    // the effective revision's sealed bytes, read back through the service.
    configurationAssetReader:
      options.configurationAssetReader ??
      ((installationId: string) => service.readConfigurationAsset(installationId, 'effective'))
  };
}
