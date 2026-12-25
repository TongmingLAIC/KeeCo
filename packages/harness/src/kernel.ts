import { FiberState, Inject, type Context, type Plugin } from '@keeco/cordis';
import type {
  Call,
  KernelCapabilities,
  KernelCapability,
  KernelError,
  KernelErrorCode
} from '@keeco/kernel-api';
import { newEntityId } from '@keeco/ids';
import type { ToolRuntime } from './runtime/tools.js';

/** `ui` lives in the browser and never reaches a host. */
export type HostCapability = Exclude<KernelCapability, 'ui'>;

export class KernelRefusal extends Error implements KernelError {
  constructor(
    readonly code: KernelErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'KernelRefusal';
  }
}

type TakesCall<Method> = Method extends (call: infer First, ...rest: never[]) => unknown
  ? [First] extends [Call]
    ? true
    : false
  : false;
type PortMethods = {
  readonly [K in HostCapability]: {
    readonly [M in keyof KernelCapabilities[K]]: TakesCall<KernelCapabilities[K][M]>;
  };
};
/** True marks a method that acts for a caller, so its first argument must be a live Call. */
const portMethods: PortMethods = {
  authorization: { check: true, request: true, people: true },
  connections: { provider: false, accounts: true, open: true },
  channels: { provide: false, send: true },
  storage: { collection: false, transaction: true },
  files: { read: true, write: true },
  resources: { kind: false },
  tools: { bind: false },
  systemPrompt: { section: false, context: false },
  sessions: { start: true, send: true, read: true, onSettled: false, provideAgent: false },
  models: { generate: true, provide: false },
  jobs: { define: false, schedule: true, cancel: true },
  routes: { mount: false },
  notifications: { send: true },
  device: { run: true, folder: true, audio: true, computer: true },
  systemRecords: { access: true, run: true }
};

/** What a host states about a call. A plugin sees the principal, the origin and the signal only. */
export type CallSource = Pick<Call, 'principal' | 'origin'> & {
  readonly signal?: AbortSignal;
  /** The declared permission of the entry point. The host's admission enforces it. */
  readonly permission?: string;
  /** The host's own proof of the caller, which its admission verifies again. */
  readonly evidence?: unknown;
};

/** The calls one installation is serving. Nothing outside this set is accepted as a Call. */
export class KernelCalls {
  private readonly live = new WeakMap<object, CallSource>();
  private readonly cleanups = new WeakMap<object, Set<() => void>>();

  onSettled(call: Call, close: () => void): void {
    this.assertLive(call);
    const cleanups = this.cleanups.get(call) ?? new Set<() => void>();
    cleanups.add(close);
    this.cleanups.set(call, cleanups);
  }
  constructor(private readonly stopped: AbortSignal) {}

  run<T>(source: CallSource, body: (call: Call) => T | Promise<T>): Promise<T>;
  run<T, Extra extends object>(
    source: CallSource,
    body: (call: Call & Extra) => T | Promise<T>,
    extra: Extra
  ): Promise<T>;
  async run<T>(
    source: CallSource,
    body: (call: never) => T | Promise<T>,
    extra: object = {}
  ): Promise<T> {
    if (this.stopped.aborted) throw withdrawn();
    const call = Object.freeze({
      ...extra,
      id: newEntityId(),
      principal: source.principal,
      origin: source.origin,
      signal: source.signal ? AbortSignal.any([this.stopped, source.signal]) : this.stopped
    });
    this.live.set(call, source);
    try {
      return await body(call as never);
    } finally {
      this.live.delete(call);
      for (const close of this.cleanups.get(call) ?? []) close();
      this.cleanups.delete(call);
    }
  }

  assertLive(call: unknown): void {
    this.sourceOf(call);
  }
  sourceOf(call: unknown): CallSource {
    const source = typeof call === 'object' && call !== null ? this.live.get(call) : undefined;
    if (!source || (call as Call).signal.aborted) throw withdrawn();
    return source;
  }
}

const withdrawn = () =>
  new KernelRefusal('withdrawn', 'The call has settled or the installation has stopped.');

export interface KernelInstallation {
  /** The Loader entry's own context: effects end with the installation, contracts resolve here. */
  readonly entry: Context;
  readonly calls: KernelCalls;
}

export interface KernelPort<K extends HostCapability> {
  /** Host services the port needs. The installation waits for them and remounts with them. */
  readonly inject?: readonly string[];
  open(installation: KernelInstallation): KernelCapabilities[K];
}
/** What a host offers. A capability is listed only when its whole interface works there. */
export type KernelPorts = {
  readonly [K in HostCapability]?: KernelPort<K> &
    (K extends 'tools' ? Partial<Pick<ToolRuntime, 'pluginToolContracts'>> : unknown);
};

function guardedPort<K extends HostCapability>(
  name: K,
  port: KernelCapabilities[K],
  calls: KernelCalls,
  stopped: AbortSignal
): KernelCapabilities[K] {
  const source = port as unknown as Record<string, (...args: unknown[]) => unknown>;
  const guarded = Object.create(null) as Record<string, unknown>;
  for (const [method, takesCall] of Object.entries(portMethods[name]))
    guarded[method] = takesCall
      ? async (...args: unknown[]) => {
          calls.assertLive(args[0]);
          return source[method]!(...args);
        }
      : (...args: unknown[]) => {
          if (stopped.aborted) throw withdrawn();
          return source[method]!(...args);
        };
  return Object.freeze(guarded) as unknown as KernelCapabilities[K];
}

type KernelPlugin = Plugin.Object & { readonly kernel: true };
export const isKernelPlugin = (plugin: Plugin): plugin is KernelPlugin =>
  (plugin as { readonly kernel?: unknown }).kernel === true;

/** Throws unless the host offers everything a kernel plugin requests. Nothing is mounted yet. */
export function requestedCapabilities(
  plugin: Plugin,
  ports: KernelPorts,
  label = plugin.name ?? 'plugin'
): readonly HostCapability[] {
  if (!isKernelPlugin(plugin)) return [];
  if (typeof plugin.apply !== 'function')
    throw new TypeError(`${label}: a kernel plugin is an object with apply(ctx)`);
  if (plugin.provide)
    throw new TypeError(`${label}: a kernel plugin cannot provide a Cordis service`);
  const requested = Object.keys(Inject.resolve(plugin.inject));
  const missing = requested.filter((name) => !Object.hasOwn(ports, name));
  if (missing.length)
    throw new KernelRefusal(
      'unavailable',
      `${label} requests capabilities this host does not offer: ${missing.join(', ')}`
    );
  return requested as HostCapability[];
}

const mounted = new WeakMap<KernelPorts, WeakMap<Plugin, Plugin>>();

/**
 * How every Loader obtains a module. A plugin marked `kernel: true` receives the capabilities it
 * requested, each bound to its installation, and nothing else of the host. Others mount as they are.
 */
export function installedPlugin(plugin: Plugin, ports: KernelPorts, label?: string): Plugin {
  if (!isKernelPlugin(plugin)) return plugin;
  const names = requestedCapabilities(plugin, ports, label);
  let wrappers = mounted.get(ports);
  if (!wrappers) mounted.set(ports, (wrappers = new WeakMap()));
  let wrapper = wrappers.get(plugin);
  if (!wrapper) {
    wrapper = {
      ...(plugin.name ? { name: plugin.name } : {}),
      ...(plugin.Config ? { Config: plugin.Config } : {}),
      inject: [...new Set(names.flatMap((name) => ports[name]!.inject ?? []))],
      async apply(entry: Context, config: unknown) {
        const stopping = new AbortController();
        const calls = new KernelCalls(stopping.signal);
        const open = <K extends HostCapability>(name: K) =>
          guardedPort(name, ports[name]!.open({ entry, calls }), calls, stopping.signal);
        const capabilities = Object.fromEntries(names.map((name) => [name, open(name)]));
        const fiber = entry.plugin({
          name: plugin.name ?? 'plugin',
          apply: (own: Context) =>
            plugin.apply(
              Object.freeze({
                ...capabilities,
                effect: (start: () => () => void, label?: string) => own.effect(start, label)
              }) as never,
              config
            )
        });
        // Registered after the plugin's own fiber, so its calls end before its cleanup runs.
        entry.effect(() => () => stopping.abort(), 'kernel calls');
        await fiber;
        if (fiber.state !== FiberState.ACTIVE) throw new Error('kernel plugin did not activate');
      }
    } satisfies Plugin.Object;
    wrappers.set(plugin, wrapper);
  }
  return wrapper;
}
