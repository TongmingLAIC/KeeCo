import type { ModelClient, ToolCapability } from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import {
  createInstallationLifecycleSurface,
  type HarnessBootstrap,
  type InstallationLifecycleSurface
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import type { MonitorService } from '@keeco/monitor';
import {
  PgPluginOwnerStore,
  PgPluginPlatformStore,
  PluginPlatformService
} from '@keeco/plugin-platform';
import { cordisHost } from '@keeco/plugins';
import type { createPool } from '@keeco/storage';
import { join } from 'node:path';
import { nativePluginKey } from '../../cordis-native-executor.js';
import { nativeHostServices } from '../../cordis-native-services.js';
import type { ApiStartupCleanup } from '../../startup-cleanup.js';

type Pool = ReturnType<typeof createPool>;

export interface PluginPlatformAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly harness: HarnessBootstrap;
  readonly monitor: MonitorService;
  readonly startupCleanup: ApiStartupCleanup;
  /** Live governed model client for installed-service mounting, resolved per call. */
  readonly governedModelClient: () => ModelClient | null;
}

export interface PluginPlatformAssembly {
  readonly pluginPlatformStore: PgPluginPlatformStore | null;
  readonly pluginPlatform: PluginPlatformService | null;
  readonly installationLifecycle: InstallationLifecycleSurface | null;
  /** Written later by the plugin target wiring; read by installed-service mounting. */
  readonly installedToolDefinition: {
    current?: (id: string) => ToolCapability | null;
  };
}

/**
 * B02: the plugin platform plane — the store stays reachable besides the
 * service (the explicit content acquisition route seals the installed content
 * digest on the package row through it the moment bytes land in the harness
 * package store), plus the unified installation lifecycle surface for the API
 * role: the durable control gate over the 0146 tables, the package store for
 * imported content, and enable/disable that mounts generations on the platform
 * runtime's harness host. Database + local artifact root required; absent
 * either, the surface stays null and lifecycle routes refuse rather than
 * degrade (same honesty rule as the catalog and plugin surfaces).
 */
export async function assemblePluginPlatform(
  deps: PluginPlatformAssemblyDeps
): Promise<PluginPlatformAssembly> {
  const { pool, config, harness, monitor, startupCleanup } = deps;
  const pluginPlatformStore = pool ? new PgPluginPlatformStore(pool) : null;
  const pluginPlatform = pool
    ? new PluginPlatformService(pluginPlatformStore!, {
        hostVersions: cordisHost,
        ownerStore: new PgPluginOwnerStore(pool),
        ownerId: newEntityId()
      })
    : null;
  if (pluginPlatform) startupCleanup.borrow('plugin-platform', () => pluginPlatform.close());
  const installationLifecycle =
    pool && config.artifacts?.directory
      ? createInstallationLifecycleSurface({
          pool,
          bootstrap: harness,
          role: 'api',
          packageStoreRoot: join(config.artifacts.directory, 'harness-packages'),
          actor: 'api'
        })
      : null;
  const installedToolDefinition: {
    current?: (id: string) => ToolCapability | null;
  } = {};
  if (installationLifecycle) {
    harness.useInstallationServices(async (request) => {
      const row = await pool!.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM plugin_installations WHERE id=$1 AND revoked_at IS NULL',
        [request.installationId]
      );
      if (!row.rows[0]) throw new Error('installation services require a live installation');
      const tenantId = row.rows[0].tenant_id;
      const installationId = request.installationId!;
      const name = 'plugin.' + nativePluginKey(installationId);
      return nativeHostServices(request, tenantId, deps.governedModelClient, () =>
        harness.capabilityCatalog.registerInstallation(name, () => {
          const generation = harness.installationGeneration(installationId);
          if (!generation || generation.publicationId !== request.publicationId) return undefined;
          const definition = installedToolDefinition.current?.(name);
          return definition?.inputSchema
            ? {
                name,
                description: definition.description ?? name,
                parameters: definition.inputSchema,
                sideEffect: definition.sideEffect,
                catalogScope: { tenantId }
              }
            : undefined;
        })
      );
    });
    // Startup recovery (§10.6, R05): settle what no one else is working.
    // Foreign-owner operations with fresh heartbeats belong to LIVE peer
    // processes and are left to them; stale-heartbeat rows are adopted via
    // the liveness CAS — cleanup tasks for their recorded resources, the
    // operations settle as recovery-manual failures — BEFORE this process
    // serves any management action, so stale intents never block fresh
    // idempotent keys.
    const reclaimed = await installationLifecycle.service.recoverUnsettledOperations();
    for (const item of reclaimed) {
      if (item.action === 'reclaimed')
        monitor.record({
          layer: 'L3',
          level: 'warn',
          component: 'plugin-platform',
          name: 'harness.recovery_reclaimed',
          message: `operation ${item.operationId} was left unsettled by a previous process and now requires re-submission`
        });
      else if (item.action !== 'resumed')
        monitor.record({
          layer: 'L3',
          level: 'info',
          component: 'plugin-platform',
          name: 'harness.recovery_live_elsewhere',
          message: `operation ${item.operationId} stayed with its ${
            item.action === 'live-elsewhere' ? 'live owner' : 'winning claimant'
          }; this process left it alone`
        });
    }
    // R05: the observed runtime follows the durable desired state — every
    // installation recorded as enabled is mounted again on this process.
    const remounted = await installationLifecycle.service.remountDesiredEnabled();
    for (const item of remounted) {
      if (item.outcome === 'skipped')
        monitor.record({
          layer: 'L3',
          level: 'info',
          component: 'plugin-platform',
          name: 'harness.remount_skipped',
          message: `installation ${item.installationId} stayed unmounted this start; its desired state stands and a later enable converges it`
        });
    }
    // P07/B02: converge this process's live generations with the committed
    // durable head — the post-commit crash window (durable commit landed,
    // the in-process switch died) and the live-stale association gap. The
    // configuration-asset source is the durable byte store (0156), so the
    // pass always runs; a revision sealed before that store existed
    // converges nothing and is reported, never silently skipped.
    {
      const reconciled = await installationLifecycle.service.reconcileInstallations({
        assetOf: installationLifecycle.configurationAssetReader
      });
      for (const item of reconciled) {
        if (item.action === 'switched')
          monitor.record({
            layer: 'L3',
            level: 'info',
            component: 'plugin-platform',
            name: 'harness.reconcile_switched',
            message: `installation ${item.installationId} converged to its committed publication after a missed switch`
          });
        else if (item.action !== 'current')
          monitor.record({
            layer: 'L3',
            level: 'warn',
            component: 'plugin-platform',
            name: 'harness.reconcile_unavailable',
            message: `installation ${item.installationId} could not converge to its committed publication (${item.reason ?? item.action})`
          });
      }
    }
  }
  return { pluginPlatformStore, pluginPlatform, installationLifecycle, installedToolDefinition };
}
