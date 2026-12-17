import {
  permissionControlPlugin,
  permissionControlProjection
} from '@keeco/plugins/permission-control';
import { Context, Logger, createConsoleExporter, type Exporter, type Fiber } from '@keeco/cordis';
import type { Plugin } from '@keeco/plugin-metadata';
import cordisManifest from '@keeco/cordis/package.json' with { type: 'json' };
import loaderManifest from '@keeco/cordis-plugin-loader/package.json' with { type: 'json' };
import type { AgentContextService } from '@keeco/agent-context';
import type { MonitorService } from '@keeco/monitor';
import monitorPanel, { monitorPackage, monitorProjection } from '@keeco/plugins/monitor';
import { HarnessBootstrap } from '@keeco/execution-plane';
import {
  agentContextRegistration,
  apiBundle,
  monitorRegistration,
  openComposition,
  personalLocalBundle,
  personalLocalRegistrations,
  platformBundle,
  resolveProfile,
  type Composition,
  type CompositionBundle,
  type CompositionPatch,
  type CompositionEntry,
  type PersonalLocalPluginOptions,
  type ResolvedProfile
} from '@keeco/plugins';

export const CORDIS_VERSION: string = cordisManifest.version;

export interface PlatformRuntime {
  readonly context: Context;
  readonly monitor: MonitorService;
  readonly agentContext: AgentContextService;
  /** Same Loader session buildApp continues with the API profile rows. */
  readonly composition: Composition;
  readonly compositionProfile: ResolvedProfile;
  readonly compositionRevisionId: string;
  /**
   * Owns execution generations between business consumers and the platform services
   * they borrow. The entry drains consumers before closing this runtime.
   */
  readonly harness: HarnessBootstrap;
  /** Live platform prerequisites, checked before admitting new API requests. */
  healthIssues(): readonly string[];
  /** True once the foundation effect reported actual release; not a general disposal proof. */
  get released(): boolean;
  /** False when the composition leaves permission control disabled. */
  readonly permissionControlEnabled: boolean;
  close(): Promise<void>;
}

interface PlatformRuntimeStart {
  readonly bundles: readonly CompositionBundle[];
  /** Trusted modules mounted after the foundation trio, in mount order. */
  readonly extraModules: readonly { name: string; plugin: Plugin }[];
  /** Entry ids of the extra modules, for reverse-order disposal. */
  readonly extraFiberIds: readonly string[];
  readonly monitorCapacity: number;
  readonly contextConfig: unknown;
  readonly patches: readonly CompositionPatch[];
  readonly ownerId: string;
  readonly local?: boolean;
}

/**
 * Application composition root: owns the official Cordis Context, mounts platform
 * plugins and coordinates shutdown. Deliberately lives in the app entry, not a package.
 */
async function startPlatformRuntime(start: PlatformRuntimeStart): Promise<PlatformRuntime> {
  const context = new Context();
  let diagnosticMonitor: MonitorService | undefined;
  const processExporter = createConsoleExporter();
  const logExporter: Exporter = {
    export(message) {
      processExporter.export(message);
      diagnosticMonitor?.record({
        layer: 'L4',
        level: message.type === 'debug' ? 'info' : message.type,
        component: 'cordis',
        name: `cordis.${message.type}`,
        message: `${message.name}: ${Logger.safeFormat(message)}`
      });
    }
  };
  context.logger.exporter(logExporter);
  let monitorFiber: Fiber | undefined;
  let agentContextFiber: Fiber | undefined;
  let foundationFiber: Fiber | undefined;
  const extraFibers: Fiber[] = [];
  let composition: Composition | undefined;
  try {
    const profile = resolveProfile(
      start.bundles,
      {
        '@keeco/cordis': cordisManifest.version,
        '@keeco/cordis-plugin-loader': loaderManifest.version
      },
      start.patches
    );
    composition = openComposition(context, profile.entries);
    let released = false;
    const foundation: Plugin = {
      name: 'keeco-foundation',
      inject: ['monitor'],
      apply(scope: Context) {
        const monitor = scope.monitor;
        scope.effect(() => {
          monitor.record({
            layer: 'L4',
            level: 'info',
            component: 'cordis',
            name: 'scope.activated',
            message: 'Official Cordis foundation scope activated'
          });
          return () => {
            released = true;
            monitor.record({
              layer: 'L4',
              level: 'info',
              component: 'cordis',
              name: 'scope.released',
              message: 'Foundation effect release acknowledged'
            });
          };
        }, 'keeco-foundation-observer');
      }
    };
    foundation.session = { plugin: { ...foundation } };
    // Permission control is the one platform module a deployment may leave disabled.
    // Nothing asks for confirmation without it; a call that would need any is refused.
    // The platform mounts it itself, so only a deployment patch turns it off: a profile's
    // own row does not.
    const permissionControlEnabled =
      start.patches.findLast((patch) => patch.id === 'keeco-permission-control')?.disabled !== true;
    const fibers = await composition.mountAll([
      { name: '@keeco/foundation', plugin: foundation },
      ...(permissionControlEnabled
        ? [
            {
              name: '@keeco/plugins/permission-control',
              plugin: permissionControlPlugin,
              ...(start.local ? { projection: permissionControlProjection } : {})
            }
          ]
        : []),
      agentContextRegistration(start.contextConfig),
      monitorRegistration(start.monitorCapacity),
      {
        name: monitorPackage,
        plugin: monitorPanel,
        ...(start.local ? { projection: monitorProjection } : {})
      },
      ...start.extraModules
    ]);
    foundationFiber = fibers.get('keeco-foundation');
    monitorFiber = fibers.get('keeco-monitor');
    agentContextFiber = fibers.get('keeco-agent-context');
    for (const id of start.extraFiberIds) {
      const fiber = fibers.get(id);
      if (!fiber) throw new Error(`Platform runtime module ${id} did not mount`);
      extraFibers.push(fiber);
    }
    const monitor = context.monitor;
    diagnosticMonitor = monitor;
    const agentContext = context.agentContext;
    if (!permissionControlEnabled)
      monitor.record({
        layer: 'L4',
        level: 'info',
        component: 'cordis',
        name: 'permission_control.disabled',
        message:
          'Permission control is not enabled: calls that need confirmation are refused with the reason.'
      });
    // Generation teardown can use the storage and diagnostic services mounted above.
    const harness = new HarnessBootstrap({
      role: 'api',
      ownerId: start.ownerId,
      decisionSupervisor: monitor.decisions,
      logExporter,
      lifecycleOwner: context
    });
    let closing: Promise<void> | undefined;
    return {
      context,
      monitor,
      agentContext,
      composition,
      compositionProfile: profile,
      compositionRevisionId: profile.id,
      harness,
      healthIssues() {
        return composition!.healthIssues([
          'keeco-monitor',
          'keeco-agent-context',
          'keeco-foundation',
          ...start.extraFiberIds
        ]);
      },
      get permissionControlEnabled() {
        return permissionControlEnabled;
      },
      get released() {
        return released;
      },
      close() {
        closing ??= (async () => {
          // The entry has stopped the dispatch pump and its Run orchestrator. Keep
          // their backing services available until generation cleanup is confirmed.
          await harness.closeAndConfirm();
          const failures: unknown[] = [];
          const release = async (work: () => Promise<unknown>) => {
            try {
              await work();
            } catch (error) {
              failures.push(error);
            }
          };
          await release(() => foundationFiber!.dispose());
          // Official Fiber disposal can resolve even when an effect failed.
          if (!released)
            failures.push(new Error('Foundation resource release was not acknowledged'));
          await release(() => agentContextFiber!.dispose());
          if (!agentContext.released)
            failures.push(new Error('Agent context service release was not acknowledged'));
          await release(() => monitorFiber!.dispose());
          // Reverse mount order: domain adapters before the storage owner,
          // so the single SQLite database closes after its borrowers.
          for (const fiber of [...extraFibers].reverse()) await release(() => fiber.dispose());
          await release(() => composition!.dispose());
          await release(() => context.fiber.dispose());
          if (failures.length) throw new AggregateError(failures, 'Platform Cordis cleanup failed');
        })().catch((error) => {
          closing = undefined;
          throw error;
        });
        return closing;
      }
    };
  } catch (error) {
    const started = [foundationFiber, agentContextFiber, monitorFiber, ...extraFibers].filter(
      (fiber) => fiber !== undefined
    );
    const releaseFailures: unknown[] = [];
    for (const fiber of started) {
      try {
        await fiber.dispose();
      } catch (reason) {
        releaseFailures.push(reason);
      }
    }
    const loader = await Promise.allSettled([composition?.dispose()]);
    const loaderFailures = loader.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    const rootSettled = await Promise.allSettled([context.fiber.dispose()]);
    for (const result of rootSettled) {
      if (result.status === 'rejected') releaseFailures.push(result.reason);
    }
    if (releaseFailures.length || loaderFailures.length)
      throw new AggregateError(
        [error, ...releaseFailures, ...loaderFailures.map((result) => result.reason)],
        'Platform Cordis activation failed and cleanup was incomplete',
        { cause: error }
      );
    throw error;
  }
}

/** The PostgreSQL API entrypoint's runtime: platform + api profile rows. */
export async function createPlatformRuntime(
  monitorCapacity: number,
  contextConfig: unknown = {},
  patches: readonly CompositionPatch[] = [],
  ownerId = 'api'
): Promise<PlatformRuntime> {
  return startPlatformRuntime({
    bundles: [platformBundle, apiBundle],
    extraModules: [],
    extraFiberIds: [],
    monitorCapacity,
    contextConfig,
    patches,
    ownerId
  });
}

export interface LocalPlatformRuntimeOptions extends PersonalLocalPluginOptions {
  readonly workspaceEntries?: readonly CompositionEntry[];
  readonly monitorCapacity: number;
  /** dataRoot database file; the composition opens it exactly once (interfaces.md §2). */
  readonly sqliteFilename: string;
  /** Harness bootstrap owner identity; defaults to 'local'. */
  readonly ownerId?: string;
  readonly contextConfig?: unknown;
  readonly patches?: readonly CompositionPatch[];
}

/**
 * The personal-local entrypoint's runtime (edge-cloud stage A): the same
 * composition mechanism with the platform rows plus the personal-local data
 * slice over the single SQLite owner. One process carries both logical
 * owner roles locally; no second runtime abstraction is created.
 */
export async function createLocalPlatformRuntime(
  options: LocalPlatformRuntimeOptions
): Promise<PlatformRuntime> {
  const registrations = personalLocalRegistrations(options.sqliteFilename, options);
  return startPlatformRuntime({
    bundles: [
      platformBundle,
      {
        ...personalLocalBundle,
        entries: [
          ...(options.workspaceEntries ?? []),
          ...personalLocalBundle.entries.flatMap((entry) =>
            options.localOwner && entry.id === 'personal-local-storage'
              ? [{ ...entry }, { id: 'keeco-identity-device', name: '@keeco/identity/device' }]
              : options.admissionRuns === true && entry.id === 'personal-local-sessions'
                ? [{ id: 'personal-local-runs', name: '@keeco/personal-local-runs' }, { ...entry }]
                : [{ ...entry }]
          ),
          ...(options.admissionRuns === true
            ? [{ id: 'keeco-office', name: '@keeco/plugins/documents' }]
            : [])
        ]
      }
    ],
    extraModules: registrations,
    local: true,
    extraFiberIds: registrations.map((registration) => {
      if (!registration.id) throw new Error(`Missing Cordis fiber id: ${registration.name}`);
      return registration.id;
    }),
    monitorCapacity: options.monitorCapacity,
    contextConfig: options.contextConfig ?? {},
    patches: options.patches ?? [],
    ownerId: options.ownerId ?? 'local'
  });
}
