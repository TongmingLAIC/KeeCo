import { Loader, type EntryOptions } from '@keeco/cordis-plugin-loader/portable';
import { FiberState, Inject, symbols, type Context, type Fiber } from '@keeco/cordis';
import type { Plugin } from '@keeco/plugin-metadata';
import { releaseModule, releasePluginDeclaration, type PluginDeclaration } from '@keeco/contracts';
import { installedPlugin, requestedCapabilities, type KernelPorts } from '@keeco/harness/kernel';
import { bundleToolContract, verifyPluginCapabilities } from '@keeco/harness/portable';
import {
  readRuntimeProjection,
  type RuntimePluginProjection,
  type RuntimePluginSnapshot
} from './projection.js';
import { composeProfile, type CompositionEntry } from './compose.js';
import { controlledPluginIsActive } from './control.js';

/** Reject executable-looking JSON at every publication boundary, before any Loader work. */
export function assertLiteralCompositionConfig(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if ('__jsExpr' in value) throw new Error('组合 JSON 不能包含 __jsExpr。');
  for (const child of Object.values(value)) assertLiteralCompositionConfig(child);
}

export interface PluginRegistration {
  readonly name: string;
  /** Instance selector, required when a package occurs more than once in the profile. */
  readonly id?: string;
  readonly plugin: Plugin;
  readonly config?: unknown;
  readonly projection?: RuntimePluginProjection;
}

/** Serializable description of a real scoped Cordis module. */
export interface SessionPluginDescription {
  readonly entryId: string;
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly configurable: boolean;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly config?: unknown;
}

export interface Composition {
  mount(registration: PluginRegistration): Promise<Fiber>;
  /** Creates the batch before awaiting readiness, so Cordis resolves declared dependencies. */
  mountAll(registrations: readonly PluginRegistration[]): Promise<ReadonlyMap<string, Fiber>>;
  /** Reconcile a registered host entry through the same Loader. Durable intent belongs to the plugin installation. */
  setEnabled(id: string, enabled: boolean): Promise<void>;
  /** A publication pins the controlling Fiber. The catalog follows its switchable child. */
  snapshot(view?: 'publication'): readonly {
    id: string;
    name: string;
    active: boolean;
    registered?: boolean;
    runtime?: RuntimePluginSnapshot;
    session?: SessionPluginDescription;
  }[];
  /** The original registered entrypoint, never reconstructed from tool pins. */
  sessionRegistration(id: string): PluginRegistration | undefined;
  /** Host-selected required entries; optional entries do not close unrelated admission. */
  healthIssues(requiredIds: readonly string[]): readonly string[];
  verifyCapabilities(entryIds: readonly string[], declaration: PluginDeclaration): void;
  /** Closes admission, waits for accepted mounts, then disposes the official Loader. */
  dispose(): Promise<void>;
}

/** The declaration a release ships for its built-in entries. */
export interface ReleaseContract {
  readonly entries: readonly EntryOptions[];
  readonly supply: Parameters<typeof releasePluginDeclaration>[0];
}

/**
 * Bootstrap helper over the official Loader. No module discovery or executable imports:
 * the application supplies trusted Cordis plugins; Cordis owns services and dependency state.
 */
export function openComposition(
  ctx: Context,
  source: readonly CompositionEntry[],
  bundles: readonly ReleaseContract[] = [],
  ports: KernelPorts = {}
): Composition {
  for (const entry of source) assertLiteralCompositionConfig(entry.config);
  const profile = composeProfile(source, []);
  const contracts = new Map<string, { name: string; declaration: PluginDeclaration }>();
  for (const bundle of bundles) {
    const declaration = releasePluginDeclaration(bundle.supply);
    if (!declaration) continue;
    for (const entry of bundle.entries) {
      if (contracts.has(entry.id)) throw Error(`Ambiguous Bundle ownership of entry ${entry.id}`);
      contracts.set(entry.id, { name: entry.name, declaration });
    }
  }
  const modules = new Map<string, Plugin>();
  const mounted = new Set<string>();
  const fibers = new Map<string, Fiber>();
  const projections = new Map<string, RuntimePluginProjection>();
  const generations = new WeakMap<object, number>();
  let generation = 0;
  const scope = ctx.isolate('loader');
  let loaderFiber: Fiber | null = null;
  let loader: Loader;
  let closed = false;
  let closing: Promise<void> | undefined;
  let tail: Promise<void> = Promise.resolve();

  // Public EntryTree.import override, without spoofing Node's internal ModuleLoader.
  class TrustedLoader extends Loader {
    [releaseModule](entry: EntryOptions) {
      return modules.has(entry.name) && contracts.get(entry.id)?.name === entry.name;
    }
    [bundleToolContract](entry: EntryOptions) {
      const owner = contracts.get(entry.id);
      return owner?.name === entry.name ? owner.declaration : undefined;
    }
    protected override resolveEntryConfig(_ctx: Context, config: unknown): unknown {
      assertLiteralCompositionConfig(config);
      return structuredClone(config);
    }

    override import(name: string): Plugin {
      const plugin = modules.get(name);
      if (!plugin) throw new Error(`未找到为 ${name} 注册的受信任插件。`);
      return installedPlugin(plugin, ports, name);
    }
  }
  const ensureLoader = async () => {
    if (loaderFiber) return;
    loaderFiber = scope.plugin(TrustedLoader);
    await loaderFiber;
    loader = loaderFiber.ctx.loader;
  };
  const select = (registration: PluginRegistration): CompositionEntry => {
    const candidates = profile.filter(
      (entry) =>
        entry.name === registration.name &&
        (registration.id === undefined || entry.id === registration.id)
    );
    if (!candidates.length) throw new Error(`插件 ${registration.name} 不在此配置中。`);
    if (candidates.length !== 1) throw new Error(`插件 ${registration.name} 需要实例标识。`);
    return candidates[0]!;
  };
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error('组合已关闭。'));
    const job = tail.then(operation);
    tail = job.then(
      () => {},
      () => {}
    );
    return job;
  };
  const mountBatch = async (registrations: readonly PluginRegistration[]) => {
    const selected = registrations.map((registration) => ({
      registration,
      entry: select(registration),
      projection: registration.projection
        ? readRuntimeProjection(registration.projection)
        : undefined
    }));
    const projectionKeys = new Set([...projections.values()].map((entry) => entry.key));
    for (const { projection } of selected) {
      if (!projection) continue;
      if (projectionKeys.has(projection.key))
        throw new Error(`运行时插件键 ${projection.key} 重复。`);
      projectionKeys.add(projection.key);
    }
    const ids = new Set<string>();
    const additions = new Map<string, Plugin>();
    // Validate the whole batch before registering modules or activating any plugin.
    for (const { registration, entry } of selected) {
      assertLiteralCompositionConfig(registration.config);
      if (ids.has(entry.id) || mounted.has(entry.id))
        throw new Error(`组合实例 ${entry.id} 已挂载。`);
      ids.add(entry.id);
      const existing = additions.get(registration.name) ?? modules.get(registration.name);
      if (existing && existing !== registration.plugin)
        throw new Error(`受信任插件 ${registration.name} 不能在同一组合内变更。`);
      requestedCapabilities(registration.plugin, ports, registration.name);
      additions.set(registration.name, registration.plugin);
    }
    const enabled = selected.filter(({ entry }) => !entry.disabled);
    const result = new Map<string, Fiber>();
    const retainProjections = () => {
      for (const { entry, projection } of selected) {
        if (projection) projections.set(entry.id, projection);
      }
    };
    const addedNames = [...additions.keys()].filter((name) => !modules.has(name));
    for (const [name, plugin] of additions) modules.set(name, plugin);
    const created: string[] = [];
    try {
      await ensureLoader();
      for (const { registration, entry } of selected) {
        const options: EntryOptions = {
          ...structuredClone(entry),
          ...(!('config' in entry) && registration.config !== undefined
            ? { config: structuredClone(registration.config) }
            : {})
        };
        created.push(entry.id);
        await loader.create(options);
      }
      await loader.await();
      for (const { entry } of enabled) {
        const fiber = loader.resolve(entry.id).fiber;
        if (!fiber) throw new Error(`插件 ${entry.name} 未激活。`);
        await fiber;
        // Cordis may settle a Fiber while its required services are still absent.
        if (fiber.state !== FiberState.ACTIVE)
          throw new Error(`插件 ${entry.name} 未处于激活状态（请检查所需服务）。`);
        result.set(entry.id, fiber);
      }
      for (const [id, fiber] of result) {
        fibers.set(id, fiber);
      }
      for (const { entry } of selected) mounted.add(entry.id);
      retainProjections();
      return result;
    } catch (cause) {
      const cleanupErrors: unknown[] = [];
      for (const id of created.reverse()) {
        try {
          const entry = loader.resolve(id);
          await entry?.fiber?.dispose();
          if (entry) await loader.remove(id);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      // A candidate with an unconfirmed cleanup cannot accept another batch.
      // Keep its failed Loader entries reachable for a later owner-level drain.
      if (cleanupErrors.length) {
        closed = true;
        throw new AggregateError(
          [cause, ...cleanupErrors],
          '组合候选启动失败，且其资源未完全释放。',
          { cause }
        );
      }
      for (const name of addedNames) modules.delete(name);
      throw cause;
    }
  };
  const liveEntry = (entry: CompositionEntry, view?: 'publication') => {
    const projection = projections.get(entry.id);
    const mounted = !closed && !entry.disabled && fibers.get(entry.id)?.state === FiberState.ACTIVE;
    const controlled = controlledPluginIsActive(modules.get(entry.name));
    if (view === 'publication' && projection?.management && controlled !== undefined)
      return { active: mounted, owner: undefined };
    let active = mounted && controlled !== false;
    const service =
      active && projection?.uiService
        ? (fibers.get(entry.id)?.ctx.get(projection.uiService as never) as
            { available?: boolean; [symbols.original]?: object } | undefined)
        : undefined;
    const owner =
      active && projection?.uiLifecycle === 'activation'
        ? fibers.get(entry.id)
        : service?.available
          ? (service[symbols.original] ?? service)
          : undefined;
    if (projection?.uiService) active = active && !!owner;
    return { active, owner };
  };
  return {
    verifyCapabilities(entryIds, declaration) {
      verifyPluginCapabilities(
        declaration,
        {
          pluginToolContracts: (roots) =>
            [ctx.get('tools'), ports.tools].flatMap(
              (registry) => registry?.pluginToolContracts?.(roots) ?? []
            )
        },
        entryIds.map((id) => {
          const fiber = fibers.get(id);
          if (!fiber || fiber.state !== FiberState.ACTIVE)
            throw new Error(`Bundle 条目 ${id} 未激活。`);
          return fiber;
        }),
        (name) => modules.get(name)?.session?.capabilities ?? []
      );
    },
    healthIssues(requiredIds) {
      return requiredIds.flatMap((id) => {
        const entry = profile.find((row) => row.id === id);
        const fiber = fibers.get(id);
        if (entry && liveEntry(entry).active) return [];
        const missing = fiber
          ? Object.keys(fiber.inject).filter((name) => fiber.ctx.get(name) === undefined)
          : [];
        return [
          `${id}: ${closed ? 'closed' : fiber ? FiberState[fiber.state] : 'not-mounted'}${
            missing.length ? ` (missing ${missing.join(', ')})` : ''
          }`
        ];
      });
    },
    sessionRegistration(id) {
      const entry = profile.find((row) => row.id === id);
      if (!entry || !liveEntry(entry).active) return undefined;
      const session = modules.get(entry.name)?.session;
      return entry && session
        ? {
            id: entry.id,
            name: entry.name,
            plugin: session.plugin,
            ...(session.config !== undefined ? { config: structuredClone(session.config) } : {})
          }
        : undefined;
    },
    snapshot(view) {
      return profile.map((entry) => {
        const session = modules.get(entry.name)?.session;
        const projection = projections.get(entry.id);
        const { active, owner } = liveEntry(entry, view);
        if (owner && !generations.has(owner)) generations.set(owner, ++generation);
        return {
          id: entry.id,
          name: entry.name,
          registered: mounted.has(entry.id),
          active,
          ...(projection
            ? {
                runtime: {
                  key: projection.key,
                  version: projection.version,
                  ...(projection.management ? { management: { ...projection.management } } : {}),
                  ...(projection.uiService || projection.uiLifecycle
                    ? {
                        ui: {
                          active,
                          generation: active && owner ? generations.get(owner)! : null
                        }
                      }
                    : {})
                }
              }
            : {}),
          ...(session
            ? {
                session: {
                  entryId: entry.id,
                  name: entry.name,
                  capabilities: [...(session.capabilities ?? [])],
                  inject: Object.keys(Inject.resolve(session.plugin.inject)),
                  provide:
                    typeof session.plugin.provide === 'string'
                      ? [session.plugin.provide]
                      : [...(session.plugin.provide ?? [])],
                  configurable: Boolean(session.plugin.Config),
                  ...(session.plugin.ConfigSchema
                    ? { configSchema: structuredClone(session.plugin.ConfigSchema) }
                    : {}),
                  ...(session.config !== undefined
                    ? { config: structuredClone(session.config) }
                    : {})
                }
              }
            : {})
        };
      });
    },
    mount(registration) {
      return enqueue(async () => {
        const entry = select(registration);
        if (entry.disabled) throw new Error(`插件 ${registration.name} 在此配置中已禁用。`);
        return (await mountBatch([registration])).get(entry.id)!;
      });
    },
    mountAll(registrations) {
      return enqueue(() => mountBatch(registrations));
    },
    setEnabled(id, enabled) {
      return enqueue(async () => {
        const index = profile.findIndex((entry) => entry.id === id);
        if (index < 0 || !mounted.has(id)) throw new Error(`宿主条目 ${id} 未注册。`);
        const current = loader.resolve(id);
        if (enabled && !current.disabled && current.fiber?.state === FiberState.ACTIVE) return;
        // Await real disposal before reporting a disabled contribution. Loader's
        // configuration mutation alone is not a resource-release confirmation.
        if (!enabled) await current.fiber?.dispose();
        profile[index] = { ...profile[index]!, disabled: !enabled };
        await current.update({ disabled: !enabled });
        await loader.await();
        if (enabled) {
          const fiber = current.fiber;
          if (!fiber) throw new Error(`宿主条目 ${id} 未激活。`);
          await fiber;
          if (fiber.state !== FiberState.ACTIVE) throw new Error(`宿主条目 ${id} 缺少所需服务。`);
          fibers.set(id, fiber);
        } else fibers.delete(id);
      });
    },
    dispose() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        await tail;
        await loaderFiber?.dispose();
      })().catch((error) => {
        closing = undefined;
        throw error;
      });
      return closing;
    }
  };
}
