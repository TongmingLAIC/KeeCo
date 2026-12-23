import { decisionAdmitted, type DecisionAdmission } from './decision-principal.js';
import { capabilityPlugins, type CapabilityPlugin } from '../capability-plugins.js';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { SystemCapabilityCatalog } from '../system-capability-catalog.js';
import { awaitScheduling, type FairScheduler } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
/**
 * Unified entry bootstrap.
 *
 * Every process role — API, Worker, CLI, ACP — assembles its execution
 * targets and its DSH host through this module. `assembleExecutionTargets`
 * is the one canonical order, and `HarnessBootstrap` is the one owner of the
 * HarnessHost generations a process mounts.
 *
 * The default generation mounts the process's capability declarations as a Cordis
 * plugin. Its fiber owns registrations and releases them after accepted work drains.
 *
 * R05: a role host may carry one generation per installation plus the
 * process default composition. A second installation mounting never fails
 * with "already mounted"; disabling one installation releases only its own
 * generation and clears exactly that pointer.
 */

import {
  HarnessHost,
  DecisionService,
  type ExecutionLease,
  type GenerationSnapshot,
  type GenerationSpec,
  type HarnessGeneration,
  type DecisionProvider,
  type HostDrainResult
} from '@keeco/harness';
import type { ModuleResolver } from '@keeco/harness';
import type { EntryOptions } from '@keeco/cordis-plugin-loader';
import { Context, type Exporter, type Plugin } from '@keeco/cordis';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { DefaultGenerationContributions } from './default-contributions.js';
import type { AdapterRegistrationHandle } from '@keeco/harness/runtime/models';
import type { ModelClient, ExecutionTarget } from '@keeco/agent-runtime';
import { LocalTrustedTarget } from '@keeco/agent-runtime';
import { builtinTestCapabilities } from '@keeco/agent-runtime';
import {
  GovernedLlmAdapter,
  type GovernedInvocationResolver,
  type GovernedHistoryProjection,
  type GovernedRouteInfo
} from './models.js';
import { registerNativeTools as registerNativeToolsOn } from './native-tool-bridge.js';
import { registerGenerationContextEntries, type GenerationContextEntry } from './context.js';

export type {
  GovernedInvocationInput,
  GovernedInvocationResolver,
  GovernedRouteInfo
} from './models.js';

/** Which process role a bootstrap serves; recorded in diagnostics (I-13). */
export type HarnessRole = 'api' | 'worker' | 'cli' | 'acp';

/** Inputs to the one canonical target assembly. */
export interface ExecutionAssemblyInput {
  readonly scheduler?: FairScheduler;
  readonly modelClient: ModelClient;
  /** Native agent-tools target (API mounts it as its own Cordis plugin row). */
  readonly nativeAgentTools?: ExecutionTarget;
  /**
   * Browser-use target: declares the browser.* capabilities at
   * binding/sealing time AND executes them for legacy-ledger session runs
   * (its execute mirrors NativeAgentTools.executeCommand). Composed only
   * where the browser plane is mounted.
   */
  readonly browserToolTarget?: ExecutionTarget;
  /**
   * Computer-use target: declares the computer.* capabilities at
   * binding/sealing time AND executes them for legacy-ledger session runs.
   * Composed only where the pinned driver verified and the interaction
   * planes are mounted (the composition root gates target, session face and
   * plugin on one condition so the face never seals unservable tools).
   */
  readonly computerToolTarget?: ExecutionTarget;
  /** Plugin-platform target (`createPluginTarget(...)`). */
  readonly pluginTarget?: ExecutionTarget;
  /**
   * T4 workflow sub-task target (`WorkflowTaskTarget`) — admits the
   * `workflow.task` capability on agent runs whose binding seals a workflow
   * pin. Lazily bound to the workflow runtime (sub-task port + pump wake)
   * because the runtime is composed after the target in both entrypoints.
   */
  readonly workflowTaskTarget?: ExecutionTarget;
  /**
   * T6 connector authorization target (`ConnectorToolTarget`) — admits every
   * `connector.<id>.<op>` capability the composed adapter catalog declares.
   * Lazily bound to the credential seam's authorization service because the
   * composition order differs per entrypoint; absence fails closed.
   */
  readonly connectorTarget?: ExecutionTarget;
  readonly sandbox?: ExecutionTarget | null;
  /** Verified first-party targets from a publication's module table. */
  readonly publishedTargets?: readonly ExecutionTarget[];
}

/**
 * The canonical execution-target order every entry shares: model
 * routing first through the local trusted target, native tools, the
 * plugin-platform target, the workflow sub-task target, sandbox, then
 * publication targets — each validated distinct,
 * trusted, and non-model-routing so a published target can never shadow
 * the governed model path.
 *
 * R10.5: this factory being the ONE construction site of
 * `LocalTrustedTarget` is consolidation of assembly, NOT retirement of the
 * execution authority — the target it builds still serves the legacy
 * ledger loop's explicitly-legacy runs (see the authority record in
 * agent-runtime's target.ts). It retires when the legacy loop does.
 */
export function assembleExecutionTargets(input: ExecutionAssemblyInput): ExecutionTarget[] {
  const targets: ExecutionTarget[] = [
    new LocalTrustedTarget(input.modelClient, builtinTestCapabilities()),
    ...(input.nativeAgentTools ? [input.nativeAgentTools] : []),
    ...(input.browserToolTarget ? [input.browserToolTarget] : []),
    ...(input.computerToolTarget ? [input.computerToolTarget] : []),
    ...(input.pluginTarget ? [input.pluginTarget] : []),
    ...(input.workflowTaskTarget ? [input.workflowTaskTarget] : []),
    ...(input.connectorTarget ? [input.connectorTarget] : []),
    ...(input.sandbox ? [input.sandbox] : [])
  ];
  for (const target of input.publishedTargets ?? []) {
    if (
      target.kind !== 'local-trusted' ||
      !target.trusted ||
      !target.id.trim() ||
      target.canExecute('model.generate') ||
      targets.some((mounted) => mounted.id === target.id)
    )
      throw new Error(`Published execution target ${target.id} is not a distinct trusted target`);
    targets.push(target);
  }
  if (!input.scheduler) return targets;
  const scheduler = input.scheduler;
  return targets.map(
    (target) =>
      new Proxy(target, {
        get(owner, property) {
          if (property !== 'execute') {
            const value = Reflect.get(owner, property, owner);
            return typeof value === 'function' ? value.bind(owner) : value;
          }
          return async (...[command, runtime]: Parameters<ExecutionTarget['execute']>) => {
            // Models have provider admission; workflow.task is an orchestrator waiting
            // for children and must not occupy their physical execution slots.
            if (
              command.capabilityId === 'model.generate' ||
              command.capabilityId === 'workflow.task'
            )
              return owner.execute(command, runtime);
            let release: (() => Promise<void>) | undefined;
            try {
              release = await awaitScheduling(
                scheduler,
                {
                  id: newEntityId(),
                  requestId: command.attemptId,
                  resource: 'tool-dispatch',
                  actor: String(
                    (
                      command.input['invocation'] as
                        { principal?: { subjectId?: string } } | undefined
                    )?.principal?.subjectId ?? command.authorization.subject
                  ),
                  limit: 32,
                  actorLimit: 4
                },
                runtime?.signal
              );
            } catch {
              return {
                attemptId: command.attemptId,
                leaseGeneration: command.leaseGeneration,
                outcome: 'failed',
                error: {
                  code: 'resource_dispatch_capacity_exceeded',
                  message: 'Tool dispatch capacity unavailable'
                }
              };
            }
            let receipt: Awaited<ReturnType<ExecutionTarget['execute']>>;
            try {
              receipt = await owner.execute(command, runtime);
            } catch (error) {
              // 2026-10-15 rerun-15-07 lesson: an aborted or timed-out attempt
              // rejects here, and nothing ever reaps an 'active' dispatch row
              // whose owner threw — each abandoned attempt leaked one actor
              // slot until actorLimit (4) wedged the actor for good. The
              // harness has already abandoned this attempt and re-dispatch
              // enqueues with fresh ids, so retention prevents nothing; release.
              // Returned 'external-unknown' receipts still retain capacity.
              await release();
              throw error;
            }
            // Unknown external work retains capacity, including thrown transports.
            if (receipt.outcome !== 'external-unknown') await release();
            return receipt;
          };
        }
      })
  );
}

/** What one entry mounts onto its host generation. */
export interface HarnessMountRequest {
  readonly role: HarnessRole;
  readonly publicationId: string;
  readonly entries: readonly EntryOptions[];
  readonly moduleResolver: ModuleResolver;
  readonly ownerId: string;
  /**
   * R05: which installation this generation serves. Omitted for the
   * process-default composition. Each key holds at most one live
   * generation; a re-mount after release is a legitimate new candidate.
   */
  readonly installationId?: string;
  readonly spec?: Partial<Omit<GenerationSpec, 'publicationId' | 'entries' | 'moduleResolver'>>;
}

/**
 * One governed provider route this entry serves through its generation. When
 * `resolveInvocation` is present it is the ONLY identity source for dispatch
 * through these routes: calls it cannot bind refuse, so the governed
 * client never falls back to a default model or fallback principal. Routes
 * deliberately serving ad-hoc (non-Run) surfaces register without a resolver
 * and own an explicit controlled principal policy at the entry instead.
 */
export interface GovernedRouteRegistration {
  readonly boundNamespace?: string;
  readonly routes: Readonly<Record<string, GovernedRouteInfo>>;
  readonly clientFor: (route: string) => ModelClient;
  readonly resolveInvocation?: GovernedInvocationResolver;
  readonly historyProjection?: GovernedHistoryProjection;
}

/**
 * P08/C12: the slot discipline behind one generation snapshot — which
 * resource key of this bootstrap holds it. `kind` is the key family:
 * 'default' (the process composition), 'installation' (the serving
 * generation of one installation), 'candidate' (prepared under its own key,
 * not yet durably committed), 'retiring' (displaced by a committed switch,
 * keeping accepted in-flight work until release). Absent slot = the snapshot
 * is no longer held under any bootstrap key (transient during release) —
 * never fabricated.
 */
export interface GenerationSlotFact {
  readonly kind: 'default' | 'installation' | 'candidate' | 'retiring';
  readonly installationId?: string;
  readonly candidateId?: string;
}

/** A host generation fact plus the bootstrap slot that holds it. */
export type SlottedGenerationSnapshot = GenerationSnapshot & {
  readonly slot?: GenerationSlotFact;
};

/**
 * The per-process owner of the unified host. Construction is cheap; `mount`
 * prepares AND activates the generation; `close` drains, releases, and is
 * idempotent. The bootstrap never exposes its generation's Context outside
 * the bridges — callers receive ports and snapshots only.
 */
export class HarnessBootstrap {
  readonly host: HarnessHost;
  readonly role: HarnessRole;
  readonly ownerId: string;
  /** R05: generations by owner key — the process default plus installations. */
  private readonly generations = new Map<string, HarnessGeneration>();
  /**
   * P07: displaced live generations awaiting their release — a predecessor
   * the committed switch replaced. They keep serving their accepted
   * in-flight work until releaseGeneration drains and releases them; a
   * failed release keeps the entry reachable for diagnostics and retry.
   */
  private readonly retiring = new Map<string, HarnessGeneration>();
  private readonly contributions = {
    tools: new DefaultGenerationContributions('tools'),
    systemPrompt: new DefaultGenerationContributions('systemPrompt'),
    llm: new DefaultGenerationContributions('llm')
  };
  private readonly decisionContributions = new DefaultGenerationContributions('decision');
  private readonly decisionSupervisor: GenerationSpec['decisionSupervisor'];
  private readonly decisionFibers = new Set<PromiseLike<unknown>>();
  private dispatchScope?: { context: Context; ready: Promise<void> };
  private decisionEnabled = true;
  private decisionGuard?: () => Promise<boolean>;
  private decisionAdmission?: DecisionAdmission;
  private readonly mounting = new Map<
    string,
    { publicationId: string; task: Promise<HarnessGeneration> }
  >();
  private closing = false;
  private catalogRoutes?: {
    registration: GovernedRouteRegistration;
    handle?: AdapterRegistrationHandle;
    withdraw: () => void;
  };
  private defaultRuntimeRequested = false;
  private closePromise:
    | Promise<readonly { generationId: string; released: boolean; errors: readonly string[] }[]>
    | undefined;

  constructor(input: {
    readonly role: HarnessRole;
    readonly ownerId: string;
    readonly logExporter?: Exporter;
    readonly lifecycleOwner?: Context;
    readonly decisionSupervisor?: NonNullable<GenerationSpec['decisionSupervisor']>;
    /**
     * F01: the production session-persistence backend threaded into
     * EVERY generation this process mounts — the process default AND every
     * installation generation share the same pool-backed plugin, so the API,
     * the published worker, and ACP assemblies all persist and resume through
     * the SAME durable backend. Omitted only in the explicit no-database dev
     * mode, where bridged runs then refuse instead of silently
     * losing session history.
     */
    readonly sessionPersistence?: Plugin;
  }) {
    this.host = new HarnessHost(input.logExporter);
    this.role = input.role;
    this.ownerId = input.ownerId;
    this.decisionSupervisor = input.decisionSupervisor;
    this.sessionPersistence = input.sessionPersistence;
    this.capabilityCatalog = new SystemCapabilityCatalog(
      () => {
        const runtime = this.activeGeneration?.internalContext().get('tools') as
          ToolRuntime | undefined;
        return runtime?.definitions() ?? (this.defaultRuntimeRequested ? [] : undefined);
      },
      () => input.lifecycleOwner?.get('connectionTools')?.capabilities() ?? []
    );
    input.lifecycleOwner?.effect(() => () => this.closeAndConfirm(), 'harness generations');
  }

  private sessionPersistence: Plugin | undefined;
  private installationServices?: (request: HarnessMountRequest) => Promise<readonly Plugin[]>;

  private cleanupRecorder?: (generationId: string, reason: string) => Promise<void>;
  useCleanupRecorder(recorder: (generationId: string, reason: string) => Promise<void>): void {
    this.cleanupRecorder = recorder;
  }
  private async blockedDrain(generationId: string, outcome: string) {
    const reason = `drain:${outcome}; cleanup required`;
    await this.cleanupRecorder?.(generationId, reason);
    return { released: false, errors: [reason] };
  }

  /** Set before recovery. Every installation and candidate receives scoped host adapters. */
  useInstallationServices(
    factory: (request: HarnessMountRequest) => Promise<readonly Plugin[]>
  ): void {
    if (this.installationServices) throw new Error('installation services already configured');
    this.installationServices = factory;
  }

  /** The process-default generation — the one run routing talks to. */
  get activeGeneration(): HarnessGeneration | undefined {
    return this.generations.get('default');
  }

  /** Select a durable execution owner even while its default generation is offline. */
  durableDefaultConfigured(publicationId?: string | null): boolean {
    return (
      this.sessionPersistence !== undefined && (!!publicationId || this.defaultRuntimeRequested)
    );
  }

  /** Whether this process can currently claim and persist a bridged session. */
  activeSessionPersistence(): boolean {
    const generation = this.activeGeneration;
    return generation !== undefined && generation.hasService('sessionPersistence');
  }

  /**
   * F01 late binding for entries whose database pool is created AFTER this
   * bootstrap (the API's runtime assembles before its storage): attach the
   * production session-persistence backend before the FIRST generation
   * mounts. Refuses once any generation exists — a generation mounted
   * without persistence must never silently gain it afterwards.
   */
  useSessionPersistence(plugin: Plugin): void {
    if (this.generations.size > 0)
      throw new Error(
        `harness bootstrap (${this.role}) already holds mounted generations; the session-persistence backend must be attached before the first mount`
      );
    this.sessionPersistence = plugin;
  }

  useSystemOneAdmission(admit: DecisionAdmission): void {
    this.decisionAdmission = admit;
  }

  useSystemOneGuard(guard: () => Promise<boolean>): void {
    this.decisionGuard = guard;
  }

  /** Graph-only workers own call receipts directly. They need no Session, tools or AgentLoop. */
  async decisionContextForDispatch(): Promise<Context | undefined> {
    if (this.closing || !this.decisionEnabled) return;
    if (this.activeGeneration) return this.activeGeneration.internalContext();
    if (this.decisionGuard && !(await this.decisionGuard())) return;
    if (this.defaultRuntimeRequested || this.closing || !this.decisionEnabled) return;
    if (!this.dispatchScope) {
      const context = new Context({ label: 'graph decisions' });
      const ready = Promise.resolve().then(async () => {
        new DecisionService(context, {
          guard: async (scope) =>
            !this.closing &&
            this.decisionEnabled &&
            this.dispatchScope?.context === context &&
            ((await this.decisionGuard?.()) ?? true) &&
            (await decisionAdmitted(this.decisionAdmission, scope)),
          ...(this.decisionSupervisor && { supervisor: this.decisionSupervisor })
        });
        await context.plugin(this.decisionContributions.plugin);
        await Promise.allSettled(this.decisionFibers);
      });
      this.dispatchScope = { context, ready };
    }
    const scope = this.dispatchScope;
    await scope.ready;
    return this.dispatchScope === scope ? scope.context : undefined;
  }

  private async releaseDispatchScope() {
    const scope = this.dispatchScope;
    if (!scope) return;
    delete this.dispatchScope;
    await scope.ready.catch(() => undefined);
    await scope.context.fiber.dispose();
  }

  async setSystemOneEnabled(enabled: boolean): Promise<void> {
    this.decisionEnabled = enabled;
    if (!enabled) await this.releaseDispatchScope();
    const generations = new Set([...this.generations.values(), ...this.retiring.values()]);
    await Promise.all(
      [...generations].map((generation) => generation.setSystemOneEnabled(enabled))
    );
  }

  /** One installation's live generation, when it holds one. */
  installationGeneration(installationId: string): HarnessGeneration | undefined {
    return this.generations.get(`installation:${installationId}`);
  }

  private mountKey(request: HarnessMountRequest): string {
    return request.installationId !== undefined
      ? `installation:${request.installationId}`
      : 'default';
  }

  private candidateKey(installationId: string, candidateId: string): string {
    return `candidate:${installationId}:${candidateId}`;
  }

  /**
   * P07: prepare and activate a CANDIDATE generation for one installation
   * under its own resource key. The candidate never occupies the
   * installation's live key, so the currently serving generation keeps
   * serving while the candidate prepares — a failed preparation recycles
   * only the candidate (the old instance's release must not happen before
   * the candidate is ready). Activation through the host is the
   * committed-version + local readiness admission check: it refuses a
   * candidate that is not ready or whose publication no longer matches the
   * durable head. Idempotent per (installation, candidateId) for the SAME
   * publication; a different publication under the same candidate key is a
   * different intent and refuses.
   */
  async mountCandidate(
    request: HarnessMountRequest & { readonly candidateId: string }
  ): Promise<HarnessGeneration> {
    if (request.installationId === undefined)
      throw new Error(
        `harness bootstrap (${this.role}) candidate mounts require an installationId; the process-default composition has no candidate channel`
      );
    return this.mountSlot(
      this.candidateKey(request.installationId, request.candidateId),
      request,
      true
    );
  }

  /**
   * P07: move one installation's live slot to an already-prepared candidate.
   * Synchronous and deliberately NOT transactional — the durable commit
   * (association, effective revision, pinned closure) has already landed
   * when this runs; this call only moves the in-process pointer. The
   * displaced live generation, if any, moves to the retiring map and keeps
   * serving its accepted in-flight work until releaseGeneration drains and
   * releases it. A crash between the durable commit and this call is
   * converged by reconcile loading the same committed version — the
   * committed publication id is checked here so a stale candidate can never
   * be swapped in under a newer commit.
   */
  switchInstallation(
    installationId: string,
    candidateId: string,
    committed: { readonly publicationId: string }
  ): { readonly previousGenerationId: string | undefined } {
    const candidate = this.generations.get(this.candidateKey(installationId, candidateId));
    if (!candidate)
      throw new Error(
        `harness bootstrap (${this.role}) holds no candidate ${candidateId} for installation ${installationId}`
      );
    if (candidate.publicationId !== committed.publicationId)
      throw new Error(
        `harness bootstrap (${this.role}) candidate ${candidateId} holds publication ${candidate.publicationId} but the durable commit says ${committed.publicationId}; refusing to switch`
      );
    const liveKey = `installation:${installationId}`;
    const previous = this.generations.get(liveKey);
    this.generations.delete(this.candidateKey(installationId, candidateId));
    this.generations.set(liveKey, candidate);
    if (previous) this.retiring.set(previous.id, previous);
    return { previousGenerationId: previous?.id };
  }

  /**
   * P07: drain and release one generation by id — the retired slot's exit
   * path. Accepts a generation in the retiring map (a displaced predecessor)
   * or one still held under a map key of this bootstrap. Null when this
   * process holds no such generation at all. A failed release keeps the
   * retiring entry so diagnostics and a retry can still reach it — never
   * "cleared and forgotten" (R05.6 discipline).
   */
  async releaseGeneration(
    generationId: string,
    options: { readonly deadlineMs?: number } = {}
  ): Promise<{ released: boolean; errors: readonly string[] } | null> {
    const retiring = this.retiring.get(generationId);
    if (retiring) {
      if (retiring.admission.inFlightCount > 0) {
        const drained = await this.host.drain(retiring, {
          reason: `${this.role} retire ${generationId}`,
          deadlineMs: options.deadlineMs ?? 10_000
        });
        if (drained.outcome === 'external-unknown' || drained.outcome === 'release-failed')
          return this.blockedDrain(retiring.id, drained.outcome);
      }
      const report = await this.host.release(retiring);
      if (report.released) this.retiring.delete(generationId);
      return { released: report.released, errors: report.errors };
    }
    const key = this.findGenerationKey(generationId);
    if (key !== undefined) return this.releaseKey(key, options);
    // A failed prepare can still own packages without ever occupying a serving slot.
    const generation = this.host.generation(generationId);
    if (generation?.state !== 'release-failed') return null;
    return this.host.release(generation);
  }

  private findGenerationKey(generationId: string): string | undefined {
    for (const [key, generation] of this.generations)
      if (generation.id === generationId) return key;
    return undefined;
  }

  /**
   * Prepare and activate a generation for the default composition or one
   * installation. Activation is rejected if the publication no longer
   * matches — the durable head stays authoritative (I-07): a stale
   * candidate is never swapped in.
   */
  async mount(request: HarnessMountRequest): Promise<HarnessGeneration> {
    return this.mountSlot(this.mountKey(request), request, false);
  }

  private async mountSlot(
    key: string,
    request: HarnessMountRequest,
    candidate: boolean
  ): Promise<HarnessGeneration> {
    if (this.closing) throw new Error(`harness bootstrap (${this.role}) is closing`);
    const existing = this.generations.get(key);
    const pending = this.mounting.get(key);
    const held = existing ?? pending;
    if (held) {
      if (!candidate)
        throw new Error(
          `harness bootstrap (${this.role}/${key}) already holds generation for publication ${held.publicationId}; release it before mounting a new one`
        );
      if (held.publicationId !== request.publicationId)
        throw new Error(
          `harness bootstrap (${this.role}/${key}) holds publication ${held.publicationId}; refusing to reuse the candidate key for publication ${request.publicationId}`
        );
      return 'task' in held ? held.task : held;
    }
    const task = Promise.resolve().then(() => this.prepareSlot(key, request));
    this.mounting.set(key, { publicationId: request.publicationId, task });
    try {
      return await task;
    } finally {
      this.mounting.delete(key);
    }
  }

  private async prepareSlot(key: string, request: HarnessMountRequest): Promise<HarnessGeneration> {
    if (key === 'default') {
      this.defaultRuntimeRequested = true;
      await this.releaseDispatchScope();
    }
    const generation = await this.host.prepare({
      publicationId: request.publicationId,
      entries: request.entries,
      moduleResolver: request.moduleResolver,
      ...(request.spec ?? {}),
      decision: this.decisionEnabled && request.spec?.decision !== false,
      ...(this.decisionSupervisor && { decisionSupervisor: this.decisionSupervisor }),
      decisionGuard: async (scope) =>
        this.decisionEnabled &&
        ((await this.decisionGuard?.()) ?? true) &&
        ((await request.spec?.decisionGuard?.(scope)) ?? true) &&
        (await decisionAdmitted(this.decisionAdmission, scope)),
      ...(key === 'default'
        ? {
            decisionPlugins: [
              ...(request.spec?.decisionPlugins ?? []),
              this.decisionContributions.plugin
            ],
            hostServices: [
              ...(request.spec?.hostServices ?? []),
              ...Object.values(this.contributions).map((source) => source.plugin)
            ]
          }
        : request.installationId && !request.spec?.hostServices && this.installationServices
          ? { hostServices: await this.installationServices(request) }
          : {}),
      // F01: bootstrap-level injection wins — every generation this process
      // mounts persists through the same production backend.
      ...(this.sessionPersistence ? { sessionPersistence: this.sessionPersistence } : {})
    });
    try {
      if (request.spec?.decision !== false && generation.spec.decision !== this.decisionEnabled)
        await generation.setSystemOneEnabled(this.decisionEnabled);
      await this.host.activate(generation, {
        publicationId: request.publicationId,
        makeDefault: key === 'default'
      });
    } catch (error) {
      const report = await this.host.release(generation);
      throw new Error(
        `generation activation failed for publication ${request.publicationId}${
          report.errors.length ? ` (release errors: ${report.errors.join('; ')})` : ''
        }`,
        { cause: error }
      );
    }
    this.generations.set(key, generation);
    if (
      request.spec?.decision !== false &&
      this.decisionEnabled !== generation.hasService('decision')
    )
      await generation.setSystemOneEnabled(this.decisionEnabled);
    return generation;
  }

  /**
   * R05.6: drain and release one installation's generation and clear its
   * pointer on confirmed release. A release failure keeps the pointer and
   * returns the report — never "cleared and forgotten".
   */
  async releaseInstallation(
    installationId: string,
    options: { readonly deadlineMs?: number } = {}
  ): Promise<{ released: boolean; errors: readonly string[] } | null> {
    return this.releaseKey(`installation:${installationId}`, options);
  }

  /** Drain and release the process-default generation. */
  async releaseDefault(
    options: { readonly deadlineMs?: number } = {}
  ): Promise<{ released: boolean; errors: readonly string[] } | null> {
    return this.releaseKey('default', options);
  }

  private async releaseKey(
    key: string,
    options: { readonly deadlineMs?: number }
  ): Promise<{ released: boolean; errors: readonly string[] } | null> {
    const pending = this.mounting.get(key);
    if (pending) await pending.task;
    const generation = this.generations.get(key);
    if (!generation) return null;
    if (generation.admission.inFlightCount > 0) {
      const drained = await this.host.drain(generation, {
        reason: `${this.role} release ${key}`,
        deadlineMs: options.deadlineMs ?? 10_000
      });
      if (drained.outcome === 'external-unknown' || drained.outcome === 'release-failed')
        return this.blockedDrain(generation.id, drained.outcome);
    }
    const report = await this.host.release(generation);
    // R05.6: the pointer clears only on confirmed release; a failed release
    // keeps the generation registered (state release-failed) so diagnostics
    // and retry can still reach it.
    if (report.released) {
      if (this.generations.get(key) === generation) this.generations.delete(key);
      // An installation switch can move this generation while its drain is awaited.
      this.retiring.delete(generation.id);
    }
    return { released: report.released, errors: report.errors };
  }

  /**
   * B07: register process-level context entries (trusted sections and
   * reference contributors) on the default generation's SystemPrompt.
   * Queues until the default generation mounts; the returned disposer
   * retracts the entry set — queued removal or applied retraction alike,
   * idempotently.
   */
  registerContextEntries(entries: readonly GenerationContextEntry[]): () => void {
    return this.contributions.systemPrompt.add((ctx) =>
      registerGenerationContextEntries(ctx, entries)
    );
  }

  /**
   * B05: register projected native/first-party tools on the default
   * generation's ToolRuntime. Before the generation exists the set queues
   * and applies at mount time; the returned disposer retracts it (queued or
   * applied alike, idempotently).
   */
  readonly capabilityCatalog: SystemCapabilityCatalog;

  /** Native, built-in and installed tools share one registration/lifecycle. */
  registerCapabilityTools(definitions: readonly ToolDefinition[]): () => void {
    const handles: (() => void)[] = [];
    try {
      for (const plugin of capabilityPlugins(definitions))
        handles.push(this.registerCapabilityPlugin(plugin));
    } catch (error) {
      for (const dispose of handles.reverse()) dispose();
      throw error;
    }
    return () => {
      for (const dispose of handles.splice(0).reverse()) dispose();
    };
  }

  registerCapabilityPlugin(plugin: CapabilityPlugin): () => void {
    const definitions = plugin.tools.map((tool) => ({
      ...tool,
      capabilityProvider: plugin.provider
    }));
    const retract = this.capabilityCatalog.register(definitions);
    try {
      const dispose = this.contributions.tools.add((ctx) =>
        registerNativeToolsOn(ctx, definitions)
      );
      return () => {
        dispose();
        retract();
      };
    } catch (error) {
      retract();
      throw error;
    }
  }

  /** Host providers survive default-generation reload; each generation owns its registration. */
  registerDecisionProvider(provider: DecisionProvider): () => void {
    return this.decisionContributions.add((ctx) => ctx.decision.registerProvider(provider));
  }

  registerDecisionPlugin(plugin: Plugin): () => void {
    return this.decisionContributions.add((ctx) => {
      const fiber = ctx.plugin(plugin);
      this.decisionFibers.add(fiber);
      return () => {
        this.decisionFibers.delete(fiber);
        return fiber.dispose();
      };
    });
  }

  registerGovernedRoutes(registration: GovernedRouteRegistration): void {
    const routes = Object.keys(registration.routes);
    if (routes.length === 0 && !registration.boundNamespace) return;
    this.contributions.llm.add((ctx) =>
      ctx.llm.registerAdapter(
        routes,
        this.governedAdapter(registration),
        registration.boundNamespace
      )
    );
  }

  /** Replace the current fiber's catalog routes atomically; replay only the latest declaration. */
  updateCatalogRoutes(registration: GovernedRouteRegistration): void {
    const routes = Object.keys(registration.routes);
    if (!routes.length && !registration.boundNamespace) {
      this.catalogRoutes?.withdraw();
      delete this.catalogRoutes;
      return;
    }
    if (this.catalogRoutes) {
      this.catalogRoutes.handle?.replace(
        routes,
        this.governedAdapter(registration),
        registration.boundNamespace ?? null
      );
      this.catalogRoutes.registration = registration;
      return;
    }
    const catalog: { registration: GovernedRouteRegistration; handle?: AdapterRegistrationHandle } =
      { registration };
    const withdraw = this.contributions.llm.add((ctx) => {
      const current = catalog.registration;
      const handle = ctx.llm.registerAdapter(
        Object.keys(current.routes),
        this.governedAdapter(current),
        current.boundNamespace
      );
      catalog.handle = handle;
      return () => {
        handle();
        delete catalog.handle;
      };
    });
    this.catalogRoutes = Object.assign(catalog, { withdraw });
  }

  private governedAdapter(registration: GovernedRouteRegistration): GovernedLlmAdapter {
    if (registration.boundNamespace && !registration.resolveInvocation)
      throw new Error('bound_provider_invocation_resolver_required');
    return new GovernedLlmAdapter(
      registration.routes,
      (route) => {
        const client = registration.clientFor(route);
        return {
          id: client.id,
          generate: (request) => client.generate(request)
        };
      },
      registration.resolveInvocation,
      registration.historyProjection,
      registration.boundNamespace
    );
  }

  /** Admit one controlled call on a generation. */
  acquire(request: {
    readonly publicationId: string;
    readonly bindingId: string;
    readonly kind: 'tool' | 'model' | 'agent' | 'background';
    readonly generationId?: string;
  }): Promise<ExecutionLease> {
    if (this.closing) throw new Error(`harness bootstrap (${this.role}) is closing`);
    const generationId = request.generationId ?? this.activeGeneration?.id;
    if (!generationId)
      throw new Error(`harness bootstrap (${this.role}) has no mounted generation`);
    return this.host.acquire({ ...request, generationId });
  }

  /** Drain a generation's accepted work. */
  drain(options: {
    readonly generationId?: string;
    readonly reason: string;
    readonly deadlineMs: number;
    readonly cancelGraceMs?: number;
  }): Promise<HostDrainResult> {
    const generation = options.generationId
      ? this.host.generation(options.generationId)
      : this.generations.get('default');
    if (!generation) throw new Error(`harness bootstrap (${this.role}) has no generation to drain`);
    return this.host.drain(generation, options);
  }

  snapshot(): readonly SlottedGenerationSnapshot[] {
    // P08/C12: annotate each host fact with the SLOT discipline behind it —
    // the bootstrap owns the resource keys, so only it can say which snapshot
    // is the process default, which installation a generation serves, which
    // are candidates (prepared, not yet committed), and which are retiring
    // (displaced by a committed switch, awaiting release). The projection is
    // read from the live maps at observation time — never cached, never
    // inferred from a state string alone.
    const slots = new Map<string, GenerationSlotFact>();
    for (const [key, generation] of this.generations) {
      if (key === 'default') slots.set(generation.id, { kind: 'default' });
      else if (key.startsWith('installation:'))
        slots.set(generation.id, {
          kind: 'installation',
          installationId: key.slice('installation:'.length)
        });
      else {
        const rest = key.slice('candidate:'.length);
        const separator = rest.indexOf(':');
        slots.set(generation.id, {
          kind: 'candidate',
          installationId: separator === -1 ? rest : rest.slice(0, separator),
          ...(separator === -1 ? {} : { candidateId: rest.slice(separator + 1) })
        });
      }
    }
    for (const [generationId] of this.retiring) slots.set(generationId, { kind: 'retiring' });
    return this.host.snapshot().map((fact) => {
      const slot = slots.get(fact.id);
      return { ...fact, ...(slot !== undefined ? { slot } : {}) };
    });
  }

  /** The structural owner may confirm shutdown only after every generation acknowledged release. */
  async closeAndConfirm(): Promise<void> {
    const failed = (await this.close()).filter((report) => !report.released);
    if (failed.length)
      throw new AggregateError(
        failed.map(
          (report) => new Error(`generation ${report.generationId}: ${report.errors.join(', ')}`)
        ),
        'Harness generation cleanup unconfirmed'
      );
  }

  /** Close admission, drain, release; repeated calls share one result. */
  close(
    options: { readonly deadlineMs?: number } = {}
  ): Promise<readonly { generationId: string; released: boolean; errors: readonly string[] }[]> {
    this.closing = true;
    this.closePromise ??= (async () => {
      await this.releaseDispatchScope();
      await Promise.allSettled([...this.mounting.values()].map((mount) => mount.task));
      const reports: { generationId: string; released: boolean; errors: readonly string[] }[] = [];
      for (const owned of [...this.host.listGenerations()].reverse()) {
        const report = await this.releaseGeneration(owned.id, options);
        if (report) reports.push({ generationId: owned.id, ...report });
      }
      if (reports.every((report) => report.released)) reports.push(...(await this.host.close()));
      return reports;
    })();
    const pending = this.closePromise;
    void pending.then(
      (reports) => {
        if (reports.some((report) => !report.released) && this.closePromise === pending)
          this.closePromise = undefined;
      },
      () => {
        if (this.closePromise === pending) this.closePromise = undefined;
      }
    );
    return pending;
  }
}
