/**
 * The unified Harness host.
 *
 * One host supervises several generations. A generation is a full native
 * world on the local Cordis kernel: its own root Cordis Context, real
 * LlmRuntime / SystemPrompt / ToolRuntime / SessionStore / AgentRegistry /
 * SessionProjectionRegistry / AgentLoop service instances from
 * ./runtime/*.ts, and a controlled Loader whose module table is
 * preloaded from a digest-locked package closure. Candidates and the active
 * generation are genuinely isolated — a candidate's LLM provider routes can
 * never collide with the running generation's, because they are different
 * service instances in different contexts.
 *
 * The host owns generation handles, admission, drains, and release order.
 * It never hands its root Context or Fibers to HTTP callers; every port
 * returns structured data or a scoped handle.
 */

import { newEntityId } from '@keeco/ids';
import {
  Context,
  FiberState,
  createConsoleExporter,
  type Exporter,
  type Fiber,
  type Plugin
} from '@keeco/cordis';
import { cloneLoaderConfig, Loader, type EntryOptions } from '@keeco/cordis-plugin-loader/portable';
import type { PluginDeclaration } from '@keeco/contracts';
import type { CompiledProfile } from './profile-core.js';
import { generationPorts } from './kernel-generation.js';
import { installedPlugin, requestedCapabilities, type KernelPorts } from './kernel.js';
import { bundleToolContract, verifyPluginCapabilities } from './runtime/plugin-capabilities.js';
import { LlmRuntime } from './runtime/models.js';
import { SystemPrompt } from './runtime/context.js';
import { ToolRuntime } from './runtime/tools.js';
import { SessionStore, SessionProjectionRegistry } from './runtime/session.js';
import { AgentRegistry } from './runtime/agent.js';
import { AgentLoop } from './runtime/agent-loop.js';
import { DecisionService, decisionProjectionDefinition } from './runtime/decision.js';
import { toolDecisionPlugin } from './runtime/tool-decision.js';
import { contextPolicyPlugin } from './runtime/context-policy.js';
import { modelSelectionPlugin } from './runtime/model-selection.js';
import { HarnessErrorCode, HarnessOperationError, sanitizeReason } from './errors.js';
import type { ModuleResolver } from './packages.js';
import {
  DrainController,
  ExecutionLease,
  GenerationAdmission,
  ScopeIdentityMap,
  mintScope,
  type DrainOptions,
  type DrainReport,
  type OwnedScope
} from './scopes.js';

/** Host version facts every publication locks and reports. */
export interface HarnessHostVersion {
  readonly cordis: string;
  readonly loader: string;
  readonly include: string;
  readonly coreServices: string;
}

export const harnessHostVersion: HarnessHostVersion = {
  cordis: '0.1.0',
  loader: '0.1.0',
  include: '0.1.0',
  coreServices: '0.1.0'
};

/** Cordis FiberState.ACTIVE — restated locally so every check reads one name. */
const FIBER_ACTIVE = FiberState.ACTIVE;

export type GenerationState =
  | 'preparing'
  | 'ready'
  | 'active'
  | 'draining'
  | 'releasing'
  | 'released'
  | 'preparation-failed'
  | 'release-failed';

/** Loader whose module table was preloaded from the package closure. */
function makeControlledLoader(
  modules: ReadonlyMap<string, Plugin>,
  contracts: ReadonlyMap<string, PluginDeclaration>,
  ports: KernelPorts
): typeof Loader {
  return class ControlledLoader extends Loader {
    [bundleToolContract](entry: EntryOptions) {
      return contracts.get(entry.id);
    }
    override import(name: string): Plugin {
      const plugin = modules.get(name);
      if (!plugin)
        throw new Error(`module ${name} is not part of this generation's package closure`);
      return installedPlugin(plugin, ports, name);
    }
  };
}

/** A generation's configuration inputs. */
export interface GenerationSpec {
  readonly publicationId: string;
  /** Composed native entries; expressions only from approved layers. */
  readonly entries: readonly EntryOptions[];
  /** Resolver over the digest-locked closure for this publication. */
  readonly moduleResolver: Pick<ModuleResolver, 'import' | 'list'> &
    Partial<Pick<ModuleResolver, 'retain'>>;
  /** Core service configs; omitted entries use the local services' defaults. */
  readonly toolsConfig?: { mode?: 'native' | 'ptc' | 'both' };
  readonly systemPromptConfig?: { personaPrefix?: string };
  readonly agentLoopConfig?: { maxParallelToolCalls?: number };
  /** Disable online inference and all its contributions while retaining readable session history. */
  readonly decision?: boolean;
  readonly decisionSupervisor?: import('@keeco/contracts').DecisionSupervisor;
  readonly decisionGuard?: (scope?: object) => Promise<boolean>;
  readonly decisionPlugins?: readonly Plugin[];
  /**
   * The production session-persistence backend plugin: mounted
   * as a core service right after `sessions`, so the generation's agent loop
   * persists and resumes session logs through the REAL durable storage
   * instead of in-process memory. A generation without it keeps in-process
   * in-memory session logs — which formal persistence mode must REFUSE to
   * admit bridged runs against (the orchestrator enforces that, not the host).
   */
  readonly sessionPersistence?: Plugin;
  /** Host-owned adapters mounted before package entries, disposed with this generation. */
  readonly hostServices?: readonly Plugin[];
  /** Immutable Bundle declaration checked during preparation, before the generation can be activated. */
  readonly pluginDeclaration?: PluginDeclaration;
  /** A Profile can select multiple Bundles. Each contract owns only entries introduced by its layer. */
  readonly bundleContracts?: CompiledProfile['bundleContracts'];
  /** Services that must be resolvable before the generation is ready. */
  readonly requiredServices?: readonly string[];
}

/** Serializable row describing one mounted entry. */
export interface GenerationEntryStatus {
  readonly id: string;
  readonly name: string;
  readonly active: boolean;
  readonly state: string;
}

/** Sanitized generation snapshot. */
export interface GenerationSnapshot {
  readonly id: string;
  readonly publicationId: string;
  readonly state: GenerationState;
  readonly isDefault: boolean;
  readonly inFlight: number;
  readonly admissionClosed: boolean;
  /** Live required-capability failures. A healthy snapshot does not reopen a drained generation. */
  readonly healthIssues: readonly string[];
  readonly entries: readonly GenerationEntryStatus[];
  /** Actual core Cordis Fibers, distinct from service lookup and package entries. */
  readonly corePlugins?: readonly GenerationEntryStatus[];
  readonly services: readonly { readonly name: string; readonly present: boolean }[];
  readonly toolCount: number;
  readonly providerCount: number;
  readonly nativeAddonModules: readonly string[];
}

/** What acquire asks the host to admit (handoff §5.2 Host.acquire). */
export interface LeaseAcquireRequest {
  /** Explicit generation for an already-bound run; omit for the default. */
  readonly generationId?: string;
  readonly publicationId: string;
  readonly bindingId: string;
  readonly kind: 'tool' | 'model' | 'agent' | 'background';
}

/** Result of releasing a generation: every failure retained. */
export interface GenerationReleaseReport {
  readonly generationId: string;
  readonly released: boolean;
  readonly errors: readonly string[];
}

/** One supervised DSH world. Created only through {@link HarnessHost.prepare}. */
export class HarnessGeneration {
  readonly id = newEntityId();
  readonly publicationId: string;
  state: GenerationState = 'preparing';
  readonly admission = new GenerationAdmission();
  readonly drainController: DrainController;
  readonly scopeIdentities = new ScopeIdentityMap();
  /** The generation's own root context — private to the host. */
  private readonly rootCtx: Context;
  private readonly loaderScopeCtx: Context;
  private loaderFiber: Fiber | undefined;
  /** Keep the owner reachable after its context is inactive, for cleanup retries. */
  private loader: Loader | undefined;
  private readonly preparedModules = new Map<string, Plugin>();
  private readonly entryFibers = new Map<string, Fiber>();
  private readonly serviceFibers: { name: string; fiber: Fiber; optional?: boolean }[] = [];
  /** P07: in-place config updates by entry id — the live overlay over the mount-time roster. */
  private readonly entryConfigUpdates = new Map<string, unknown>();
  private readonly generationScope: OwnedScope;
  private releasePromise: Promise<GenerationReleaseReport> | undefined;
  private releasePackages: (() => Promise<void>) | undefined;
  preparationError: string | undefined;

  constructor(
    readonly spec: GenerationSpec,
    exporter: Exporter = createConsoleExporter()
  ) {
    this.publicationId = spec.publicationId;
    // Only releaseOwned closes this namespace after admission and drain checks.
    this.rootCtx = new Context({ label: `generation ${this.id}` });
    this.rootCtx.logger.exporter(exporter);
    this.loaderScopeCtx = this.rootCtx.isolate('loader');
    this.drainController = new DrainController(this.admission);
    this.generationScope = mintScope(
      this.rootCtx,
      undefined,
      { kind: 'generation', id: this.id },
      this.scopeIdentities
    );
    this.rootCtx.on('internal/status', () => {
      if (this.state !== 'ready' && this.state !== 'active') return;
      const issues = this.healthIssues();
      const signature = issues.join('\n');
      if (signature === this.healthSignature) return;
      this.healthSignature = signature;
      if (issues.length)
        this.rootCtx.logger.error('generation %s unavailable: %s', this.id, signature);
      else this.rootCtx.logger.info('generation %s required capabilities recovered', this.id);
    });
  }

  private healthSignature = '';

  /** Checked synchronously at admission, including changes before observers run. */
  healthIssues(): string[] {
    const issues: string[] = [];
    const inspect = (name: string, fiber: Fiber | undefined) => {
      if (fiber?.state === FIBER_ACTIVE) return;
      const missing = fiber
        ? Object.keys(fiber.inject).filter((service) => safeGet(fiber.ctx, service) === undefined)
        : [];
      issues.push(
        `${name}: ${fiber ? fiberStateName(fiber.state) : 'not-mounted'}${
          missing.length ? ` (missing ${missing.join(', ')})` : ''
        }`
      );
    };
    for (const { name, fiber, optional } of this.serviceFibers)
      if (!optional) inspect(`core ${name}`, fiber);
    inspect('loader', this.loaderFiber);
    for (const entry of this.spec.entries) {
      if (!entry.disabled) inspect(`entry ${entry.id}`, this.entryFibers.get(entry.id));
    }
    for (const name of this.spec.requiredServices ?? defaultRequiredServices) {
      if (!this.hasService(name)) issues.push(`required service ${name}: unavailable`);
    }
    return issues;
  }

  /** Host-internal context access for bridges built inside the process. */
  internalContext(): Context {
    return this.rootCtx;
  }

  /**
   * Whether a named service is resolvable in this generation RIGHT NOW — the
   * F01.3 admission fact (formal persistence mode refuses bridged runs
   * against a generation without `sessionPersistence`), readable without
   * handing the root context to an entry.
   */
  hasService(name: string): boolean {
    return safeGet(this.rootCtx, name) !== undefined;
  }

  generationScopeKey(): object {
    return this.generationScope.key;
  }

  /**
   * P07: the generation's entry list as it stands NOW — the mount-time
   * roster with the in-place config updates overlaid. Classification and
   * diagnostics diff against this view, never against the bare spec: an
   * entry whose config was updated in place never left the generation, and
   * rewriting the spec would erase mount-time history.
   */
  /** Already prepared code; discovery must never re-import an installation. */
  preparedModule(name: string): Plugin | undefined {
    return this.preparedModules.get(name);
  }

  mountedEntries(): readonly EntryOptions[] {
    return this.spec.entries.map((entry) =>
      this.entryConfigUpdates.has(entry.id)
        ? { ...entry, config: this.entryConfigUpdates.get(entry.id) }
        : entry
    );
  }

  /**
   * P07 in-place config update through the REAL Loader update channel: the
   * Loader itself classifies the outcome — volatile-only changes (config is
   * the only diff, fiber active, ordinary values equal) commit into the
   * running fiber's references and emit `loader/volatile-update`; ordinary
   * config changes restart the entry's fiber in place. Pre-validation is the
   * caller's classification duty (C05's classifyConfigChange); this method
   * refuses only structural facts — a generation that is no longer ready or
   * active, or an entry that is not part of this generation's spec.
   */
  async updateEntryConfig(entryId: string, config: unknown): Promise<void> {
    if (this.state !== 'ready' && this.state !== 'active')
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceNotActive,
        phase: 'prepare',
        generationId: this.id,
        publicationId: this.publicationId,
        reason: `generation is ${this.state}; in-place config updates require a ready or active generation`,
        retryable: false
      });
    if (!this.spec.entries.some((entry) => entry.id === entryId))
      throw new HarnessOperationError({
        code: HarnessErrorCode.bindingMismatch,
        phase: 'prepare',
        generationId: this.id,
        publicationId: this.publicationId,
        reason: `entry ${entryId} is not part of this generation`,
        retryable: false
      });
    const loader = this.loaderFiber?.ctx.loader as Loader | undefined;
    if (!loader)
      throw new Error(`generation ${this.id} has no live loader for in-place config updates`);
    await loader.update(entryId, { config });
    this.entryConfigUpdates.set(entryId, config);
  }

  private decisionTransition = Promise.resolve();

  setSystemOneEnabled(enabled: boolean): Promise<void> {
    const change = async () => {
      if (this.releasePromise || !['preparing', 'ready', 'active'].includes(this.state)) return;
      if (enabled && this.hasService('decision')) return;
      for (const entry of [...this.serviceFibers].reverse()) {
        if (!entry.optional) continue;
        await entry.fiber.dispose();
        this.serviceFibers.splice(this.serviceFibers.indexOf(entry), 1);
      }
      if (
        !enabled ||
        !(await this.mountDecisionPlugin('decision', DecisionService, {
          guard: this.spec.decisionGuard,
          supervisor: this.spec.decisionSupervisor
        }))
      )
        return;
      await this.mountDecisionPlugin('toolDecisions', toolDecisionPlugin);
      for (const [index, contribution] of (this.spec.decisionPlugins ?? []).entries())
        await this.mountDecisionPlugin(`decision-adapter:${index}`, contribution);
    };
    return (this.decisionTransition = this.decisionTransition.then(change, change));
  }

  private async mountDecisionPlugin(
    name: string,
    plugin: Plugin,
    config?: unknown
  ): Promise<boolean> {
    let fiber: Fiber | undefined;
    try {
      fiber = this.rootCtx.plugin(plugin, config);
      await fiber;
      if (fiber.state !== FIBER_ACTIVE) throw new Error(fiberStateName(fiber.state));
      this.serviceFibers.push({ name, fiber, optional: true });
      return true;
    } catch (cause) {
      await fiber?.dispose();
      this.rootCtx.logger.warn('optional plugin %s unavailable: %s', name, sanitizeReason(cause));
      return false;
    }
  }

  /**
   * Prepare the generation: mount native services, preload the closure,
   * mount entries through the controlled Loader, and run real readiness
   * checks. On any failure every acquired resource is released in reverse
   * order and each release error is retained.
   */
  async prepare(): Promise<void> {
    const errors: unknown[] = [];
    try {
      this.releasePackages = await this.spec.moduleResolver.retain?.();
      // 1. Native core services with real instances.
      const services: [string, Plugin, unknown][] = [
        ['llm', LlmRuntime, undefined],
        ['systemPrompt', SystemPrompt, this.spec.systemPromptConfig],
        ['tools', ToolRuntime, this.spec.toolsConfig],
        ['sessions', SessionStore, undefined],
        ['sessionProjections', SessionProjectionRegistry, undefined],
        ['contextPolicy', contextPolicyPlugin, undefined],
        ['modelSelection', modelSelectionPlugin, undefined],
        ['agents', AgentRegistry, undefined],
        ['agentLoop', AgentLoop, this.spec.agentLoopConfig]
      ];
      for (const [name, plugin, config] of services) {
        const fiber = this.rootCtx.plugin(plugin, config);
        this.serviceFibers.push({ name, fiber });
        await fiber;
        if (fiber.state !== FIBER_ACTIVE)
          throw new Error(`core service ${name} did not become active (state ${fiber.state})`);
      }
      // Recovery must see outstanding receipts even when no provider is installed.
      this.rootCtx.sessionProjections.register(decisionProjectionDefinition);
      // 1.5. The production session-persistence backend: a core
      // service, mounted before any entry can depend on it, tracked and
      // released with the other service fibers. Its own apply() registers
      // the upstream `sessionPersistence` service plus the live-event
      // durability listeners.
      if (this.spec.sessionPersistence) {
        const fiber = this.rootCtx.plugin(this.spec.sessionPersistence);
        this.serviceFibers.push({ name: 'sessionPersistence', fiber });
        await fiber;
        if (fiber.state !== FIBER_ACTIVE)
          throw new Error(
            `session persistence service did not become active (state ${fiber.state})`
          );
        if (this.rootCtx.get('sessionPersistence') === undefined)
          throw new Error('session persistence plugin did not register ctx.sessionPersistence');
      }
      if (this.spec.decision !== false) await this.setSystemOneEnabled(true);
      for (const [index, plugin] of (this.spec.hostServices ?? []).entries()) {
        const fiber = this.rootCtx.plugin(plugin);
        this.serviceFibers.push({ name: `host-adapter:${index}`, fiber });
        await fiber;
        if (fiber.state !== FIBER_ACTIVE) throw new Error('host adapter did not become active');
      }
      // 2. Preload the module table from the locked closure. Entry names that
      //    are not in the closure fail HERE, before anything mounts.
      const modules = this.preparedModules;
      const ports = generationPorts(this.rootCtx);
      for (const entry of this.spec.entries) {
        if (entry.disabled) continue;
        if (modules.has(entry.name)) continue;
        const plugin = unwrapPlugin(await this.spec.moduleResolver.import(entry.name));
        requestedCapabilities(plugin, ports, entry.name);
        modules.set(entry.name, plugin);
      }
      // 3. Controlled Loader.
      const bundles =
        this.spec.bundleContracts ??
        (this.spec.pluginDeclaration
          ? [
              {
                declaration: this.spec.pluginDeclaration,
                entryIds: this.spec.entries.map((entry) => entry.id)
              }
            ]
          : []);
      const contracts = new Map<string, PluginDeclaration>();
      for (const bundle of bundles)
        for (const id of bundle.entryIds) {
          if (contracts.has(id)) throw Error(`Ambiguous Bundle ownership of entry ${id}`);
          contracts.set(id, bundle.declaration);
        }
      const ControlledLoader = makeControlledLoader(modules, contracts, ports);
      this.loaderFiber = this.loaderScopeCtx.plugin(ControlledLoader);
      await this.loaderFiber;
      const loader = this.loaderFiber.ctx.loader as Loader;
      this.loader = loader;
      // 4. Mount entries; Cordis resolves declared service dependencies.
      const created: string[] = [];
      for (const entry of this.spec.entries) {
        if (entry.disabled) continue;
        created.push(entry.id);
        await loader.create({ ...cloneLoaderConfig(entry) });
      }
      await loader.await();
      for (const entry of this.spec.entries) {
        if (entry.disabled) continue;
        const resolved = loader.resolve(entry.id);
        const fiber = resolved?.fiber;
        if (!fiber) throw new Error(`entry ${entry.name} (${entry.id}) did not activate`);
        await fiber;
        if (fiber.state !== FIBER_ACTIVE)
          throw new Error(
            `entry ${entry.name} (${entry.id}) is not active (state ${fiber.state}; check required services)`
          );
        this.entryFibers.set(entry.id, fiber);
      }
      // 5. Real readiness: services resolvable and capability projection
      //    constructible — not merely settled promises.
      for (const name of this.spec.requiredServices ?? defaultRequiredServices) {
        if (this.rootCtx.get(name) === undefined)
          throw new Error(`required service ${name} is not resolvable after mount`);
      }
      const tools = this.rootCtx.get('tools') as ToolRuntime | undefined;
      if (!tools) throw new Error('tool runtime is not resolvable after mount');
      void tools.schemas();
      for (const bundle of bundles) {
        const roots = bundle.entryIds.flatMap((id) => {
          const fiber = this.entryFibers.get(id);
          return fiber ? [fiber] : [];
        });
        verifyPluginCapabilities(
          bundle.declaration,
          tools,
          roots,
          (name) =>
            (modules.get(name) as { session?: { capabilities?: readonly string[] } } | undefined)
              ?.session?.capabilities ?? []
        );
      }
      this.state = 'ready';
    } catch (cause) {
      this.preparationError = sanitizeReason(cause);
      errors.push(cause);
      // Reverse-order release with every error retained.
      const cleanup = await this.releaseOwned();
      this.state = cleanup.errors.length ? 'release-failed' : 'preparation-failed';
      throw new HarnessOperationError(
        {
          code: HarnessErrorCode.entryUnresolvable,
          phase: 'prepare',
          generationId: this.id,
          publicationId: this.publicationId,
          reason: `generation preparation failed: ${this.preparationError}`,
          retryable: false,
          cleanupConfirmed: cleanup.errors.length === 0,
          cleanupErrors: cleanup.errors
        },
        cause
      );
    }
  }

  /**
   * Dispose every owned resource in reverse acquisition order. Re-entrant:
   * repeated calls share one completion. Never throws; failures are
   * collected in the report (I-09).
   */
  async release(): Promise<GenerationReleaseReport> {
    if (this.releasePromise) return this.releasePromise;
    this.admission.close();
    if (this.admission.inFlightCount > 0)
      return {
        generationId: this.id,
        released: false,
        errors: ['external-unknown: accepted execution leases remain; release deferred']
      };
    if (this.state !== 'release-failed') this.state = 'releasing';
    this.releasePromise = this.releaseOwned()
      .then((report) => {
        this.state = report.errors.length ? 'release-failed' : 'released';
        return report;
      })
      .finally(() => {
        if (this.state !== 'released') this.releasePromise = undefined;
      });
    return this.releasePromise;
  }

  private async releaseOwned(): Promise<GenerationReleaseReport> {
    const errors: string[] = [];
    // Fiber.dispose() propagates unconfirmed cleanup, including timeouts.
    // Only these lifecycle results confirm release; diagnostic logs may be
    // evicted, filtered, or describe unrelated observer failures.
    const run = async (label: string, action: () => Promise<unknown> | unknown): Promise<void> => {
      try {
        await action();
      } catch (error) {
        errors.push(`${label}: ${sanitizeReason(error)}`);
      }
    };
    await run('decision transition', () => this.decisionTransition);
    // Loader entries first, reverse creation order.
    if (this.loaderFiber) {
      const loader = this.loader;
      if (loader) {
        const ids = [...this.entryFibers.keys()].reverse();
        for (const id of ids) {
          await run(`entry ${id}`, async () => {
            await this.entryFibers.get(id)?.dispose();
            // The parent Loader may already have removed its row during a
            // previous incomplete drain. The retained Fiber is still ours.
            if (loader.store[id]) await loader.remove(id);
            this.entryFibers.delete(id);
          });
        }
      }
      await run('loader', () => this.loaderFiber!.dispose());
    }
    // Core services, reverse mount order.
    for (const { name, fiber } of [...this.serviceFibers].reverse()) {
      await run(`service ${name}`, () => fiber.dispose());
    }
    // Scope disposal waits async inertia; repeated calls share the result.
    await run('generation scope', () => this.generationScope.dispose());
    // Root context teardown catches anything registered outside the above.
    await run('root context', () => this.rootCtx.fiber.dispose());
    if (!errors.length && this.releasePackages) {
      await run('package usage', this.releasePackages);
      if (!errors.length) this.releasePackages = undefined;
    }
    return { generationId: this.id, released: errors.length === 0, errors };
  }

  /** Sanitized projection for snapshots and diagnostics. */
  snapshot(isDefault: boolean): GenerationSnapshot {
    const entries: GenerationEntryStatus[] = this.spec.entries.map((entry) => {
      const fiber = this.entryFibers.get(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        active: fiber?.state === FIBER_ACTIVE,
        state: fiber ? fiberStateName(fiber.state) : entry.disabled ? 'disabled' : 'not-mounted'
      };
    });
    const services = (this.spec.requiredServices ?? defaultRequiredServices).map((name) => ({
      name,
      present: safeGet(this.rootCtx, name) !== undefined
    }));
    let toolCount = 0;
    let providerCount = 0;
    try {
      const tools = safeGet(this.rootCtx, 'tools') as { schemas(): unknown[] } | undefined;
      toolCount = tools ? tools.schemas().length : 0;
      const llm = safeGet(this.rootCtx, 'llm') as { listProviders(): unknown[] } | undefined;
      providerCount = llm ? llm.listProviders().length : 0;
    } catch {
      // A snapshot must never throw because a registry is mid-transition.
    }
    return {
      id: this.id,
      publicationId: this.publicationId,
      state: this.state,
      isDefault,
      inFlight: this.admission.inFlightCount,
      admissionClosed: this.admission.isClosed || this.healthIssues().length > 0,
      healthIssues: this.healthIssues(),
      entries,
      corePlugins: [
        ...this.serviceFibers.map(({ name, fiber }) => ({
          id: `core.${name}`,
          name,
          active: fiber.state === FIBER_ACTIVE,
          state: fiberStateName(fiber.state)
        })),
        ...(this.loaderFiber
          ? [
              {
                id: 'core.loader',
                name: 'loader',
                active: this.loaderFiber.state === FIBER_ACTIVE,
                state: fiberStateName(this.loaderFiber.state)
              }
            ]
          : [])
      ],
      services,
      toolCount,
      providerCount,
      nativeAddonModules: this.spec.moduleResolver
        .list()
        .filter((resolved) => resolved.restartRequired)
        .map((resolved) => resolved.name)
    };
  }
}

const defaultRequiredServices = [
  'llm',
  'systemPrompt',
  'tools',
  'sessions',
  'sessionProjections',
  'contextPolicy',
  'modelSelection',
  'agents',
  'agentLoop'
];

function safeGet(ctx: Context, name: string): unknown {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

function fiberStateName(state: number): string {
  const names = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading'];
  return names[state] ?? `unknown-${state}`;
}

function unwrapPlugin(loaded: unknown): Plugin {
  if (loaded === null || (typeof loaded !== 'object' && typeof loaded !== 'function'))
    throw new Error('preloaded module is not a plugin');
  const module = loaded as { default?: unknown };
  if ('default' in module) {
    const def = module.default;
    if (def !== null && (typeof def === 'object' || typeof def === 'function'))
      return def as Plugin;
  }
  return loaded as Plugin;
}

/** Drain admission outcome for a generation (handoff §5.2 Host.drain). */
export interface HostDrainResult extends DrainReport {
  readonly generationId: string;
}

/** Host-level prepare/activate/acquire/drain/dispose/snapshot ports. */
export class HarnessHost {
  private readonly generations = new Map<string, HarnessGeneration>();
  private readonly preparing = new Map<string, Promise<void>>();
  private activeId: string | undefined;
  private closed = false;
  private closePromise: Promise<GenerationReleaseReport[]> | undefined;

  constructor(private readonly exporter: Exporter = createConsoleExporter()) {}

  get activeGenerationId(): string | undefined {
    return this.activeId;
  }

  /**
   * Prepare a candidate generation. Candidates never enter the active view:
   * preparing changes nothing about which generation serves calls (I-06).
   */
  async prepare(spec: GenerationSpec): Promise<HarnessGeneration> {
    this.assertOpen();
    const generation = new HarnessGeneration(spec, this.exporter);
    this.generations.set(generation.id, generation);
    const preparation = Promise.resolve().then(() => generation.prepare());
    this.preparing.set(generation.id, preparation);
    try {
      await preparation;
    } catch (error) {
      // A failed rollback still owns resources. Keep its ID reachable for retry.
      if (generation.state === 'preparation-failed') this.generations.delete(generation.id);
      throw error;
    } finally {
      this.preparing.delete(generation.id);
    }
    return generation;
  }

  /**
   * Activate a prepared candidate. The expected publication check makes the
   * switch a locatable version boundary: if the durable head moved elsewhere
   * since prepare, activation is rejected and the candidate must be released
   * by its caller (I-07, C05.4).
   */
  async activate(
    candidate: HarnessGeneration,
    expect: { publicationId: string; makeDefault?: boolean }
  ): Promise<{ readonly previousId: string | undefined }> {
    this.assertOpen();
    const healthIssues = candidate.healthIssues();
    if (candidate.state !== 'ready' || healthIssues.length)
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceNotActive,
        phase: 'commit',
        generationId: candidate.id,
        publicationId: candidate.publicationId,
        reason: `candidate is ${candidate.state}${healthIssues.length ? `: ${healthIssues.join('; ')}` : ', not ready'}`,
        retryable: false
      });
    if (candidate.publicationId !== expect.publicationId)
      throw new HarnessOperationError({
        code: HarnessErrorCode.bindingMismatch,
        phase: 'commit',
        generationId: candidate.id,
        publicationId: candidate.publicationId,
        reason: `candidate publication ${candidate.publicationId} does not match expected head ${expect.publicationId}`,
        retryable: false
      });
    const previousId = this.activeId;
    candidate.state = 'active';
    if (expect.makeDefault !== false) this.activeId = candidate.id;
    return { previousId };
  }

  /**
   * Admit one controlled call. Admission checks state and identity facts,
   * synchronously enters the in-flight count, and returns the lease whose
   * release is idempotent. Authorization is the bridge's
   * responsibility; the host enforces the version boundary (I-03, I-08).
   */
  async acquire(request: LeaseAcquireRequest): Promise<ExecutionLease> {
    this.assertOpen();
    const generation = request.generationId
      ? this.generations.get(request.generationId)
      : this.activeId
        ? this.generations.get(this.activeId)
        : undefined;
    if (!generation)
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceNotActive,
        phase: 'dispatch',
        ...(request.generationId !== undefined ? { generationId: request.generationId } : {}),
        publicationId: request.publicationId,
        reason: 'no generation is available for this call',
        retryable: false
      });
    const healthIssues = generation.healthIssues();
    if (generation.state !== 'active' || generation.admission.isClosed || healthIssues.length)
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceDraining,
        phase: 'dispatch',
        generationId: generation.id,
        publicationId: request.publicationId,
        reason: `generation ${generation.id} is ${generation.state} and closed to new calls${
          healthIssues.length ? `: ${healthIssues.join('; ')}` : ''
        }`,
        retryable: false
      });
    if (generation.publicationId !== request.publicationId)
      throw new HarnessOperationError({
        code: HarnessErrorCode.bindingMismatch,
        phase: 'dispatch',
        generationId: generation.id,
        publicationId: request.publicationId,
        reason: `binding pins publication ${request.publicationId} but generation ${generation.id} runs ${generation.publicationId}`,
        retryable: false
      });
    // Synchronous admission enter — no await between check and increment.
    if (!generation.admission.tryEnter())
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceDraining,
        phase: 'dispatch',
        generationId: generation.id,
        reason: 'admission closed during acquire',
        retryable: true
      });
    const lease = new ExecutionLease(
      {
        generationId: generation.id,
        publicationId: generation.publicationId,
        bindingId: request.bindingId,
        kind: request.kind
      },
      () => {
        generation.drainController.untrack(lease);
        generation.admission.leave();
        return Promise.resolve();
      }
    );
    generation.drainController.track(lease);
    return lease;
  }

  /** Close a generation's admission and drain accepted work. */
  async drain(generation: HarnessGeneration, options: DrainOptions): Promise<HostDrainResult> {
    if (generation.state === 'active') generation.state = 'draining';
    const report = await generation.drainController.drain(options);
    return { ...report, generationId: generation.id };
  }

  /** Release a generation fully; every failure is retained. */
  async release(generation: HarnessGeneration): Promise<GenerationReleaseReport> {
    const pending = this.preparing.get(generation.id);
    if (pending) await Promise.allSettled([pending]);
    const report = await generation.release();
    if (report.released) {
      if (this.activeId === generation.id) this.activeId = undefined;
      this.generations.delete(generation.id);
    }
    // A generation whose release failed stays registered with state
    // release-failed so diagnostics can still see its held resources (I-09).
    return report;
  }

  generation(id: string): HarnessGeneration | undefined {
    return this.generations.get(id);
  }

  listGenerations(): readonly HarnessGeneration[] {
    return [...this.generations.values()];
  }

  snapshot(): readonly GenerationSnapshot[] {
    return this.listGenerations().map((generation) =>
      generation.snapshot(generation.id === this.activeId)
    );
  }

  /** Close the whole host: every generation released in reverse creation. */
  close(): Promise<GenerationReleaseReport[]> {
    this.closed = true;
    this.closePromise ??= (async () => {
      await Promise.allSettled(this.preparing.values());
      const reports: GenerationReleaseReport[] = [];
      for (const generation of [...this.generations.values()].reverse()) {
        const report = await generation.release();
        reports.push(report);
        if (report.released) this.generations.delete(generation.id);
      }
      if (this.activeId && !this.generations.has(this.activeId)) this.activeId = undefined;
      return reports;
    })().finally(() => {
      this.closePromise = undefined;
    });
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closed)
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceDraining,
        phase: 'dispatch',
        reason: 'host is closed',
        retryable: false
      });
  }
}
