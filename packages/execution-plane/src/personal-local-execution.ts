import {
  LocalTrustedTarget,
  type ExecutionTarget,
  type ModelClient,
  type RunStore,
  type ToolCapability
} from '@keeco/agent-runtime';
import type { SessionPreviewFrame } from '@keeco/contracts';
import {
  createDispatchModelClient,
  withModelInputValidation,
  ProviderCredentialResolver,
  resolveDefaultModelIdentifier,
  PersonalLocalModelAccessPolicy,
  type ContextBudgetPolicy,
  type DispatchModelClientDeps,
  type ModelAccessPolicy,
  type ModelCatalogStore,
  type ModelMediaReader,
  type ModelOutputWriter,
  type ModelPrincipal
} from '@keeco/model-gateway';
import type { SessionPreviewPort } from './harness/runs.js';
// Type-only (phase 5d, 2026-10-23): `model-governance.ts` closes over the
// Node-only @keeco/quota and @keeco/usage barrels, so its VALUE must not ride
// this module — a portable trusted runtime (the mobile bundle) loads this file
// and would inherit that closure. Desktop compositions inject the real
// factory via `governedClient`; a host that requests `governance` without the
// factory fails loudly below instead of silently running ungoverned.
import type { createGovernedDispatchModelClient } from './model-governance.js';

/**
 * A2 model-target binding for the personal-local host (resume 2026-10-18
 * A04-2). The composition in plugins/composition mounts AgentRunService with
 * `targets: []` — honest, but it leaves every submitted run pending forever.
 * This module assembles the two halves that close that gap WITHOUT inventing
 * a second execution authority:
 *
 * 1. `createPersonalLocalModelTarget` — the model ExecutionTarget. Its
 *    ModelClient is model-gateway's dispatch client over the host's own
 *    SQLite catalog: every generate() re-resolves the binding (model → route
 *    → provider → baseUrl + sealed credential) and revalidates the provider
 *    row at dispatch time, so credential rotation is absorbed and a deleted,
 *    disabled or drifted provider refuses with ZERO requests. There is
 *    deliberately NO echo fallback here: `assembleModelClient`'s echo
 *    stand-in belongs to the trusted-local dev profile only. A personal host
 *    with an empty or unauthorized catalog fails closed instead of answering
 *    with a fake model.
 *
 * 2. `createPersonalLocalExecutionPump` — the single-flight dispatch driver
 *    (R09 semantics, the same shape app.ts's pump and the worker's tick loop
 *    each derive inline). Model-call intents are durable outbox rows; someone
 *    must run claim passes. The pump funnels interval ticks and on-demand
 *    kicks (submission, delegation admit, recovery) through one pass at a
 *    time, so a slow model call can never stack overlapping loops.
 *
 * Ownership: the assembly is execution-plane's (the integration hub) so the
 * API, the worker and the personal host share one construction; the host
 * composition (local-entry) only injects the catalog store, the credential
 * resolver over the host's SecretsBox, and the singleton actor.
 */

export interface PersonalLocalModelTargetOptions {
  readonly governance?: Pick<
    Parameters<typeof createGovernedDispatchModelClient>[0],
    'quotaGuard' | 'usageMeter' | 'traceSink' | 'goalBudget'
  >;
  /**
   * The governed-client factory (`createGovernedDispatchModelClient` itself).
   * Required exactly when `governance` is supplied — that constructor lives in
   * the Node-only model-governance module, so it reaches this composition by
   * injection, never by import.
   */
  readonly governedClient?: typeof createGovernedDispatchModelClient;
  /** Trusted host composition; all targets still use the same dispatch client. */
  readonly composeClient?: (
    local: ModelClient,
    governance: PersonalLocalModelTargetOptions['governance']
  ) => ModelClient;
  /** The host's own catalog (personal-local: SqliteModelCatalogStore). */
  readonly store: ModelCatalogStore;
  /**
   * Credential resolver over the host's sealed provider keys. Built by the
   * composition root from the SAME SecretsBox that protects the catalog rows
   * (`new ProviderCredentialResolver(await secretsAccess.box())`) — never a
   * static token and never a bypass.
   */
  readonly credentials: ProviderCredentialResolver;
  /**
   * The host's singleton actor. Doubles as the fallback principal for calls
   * without a trusted invocation context and as the default-policy subject.
   */
  readonly principal: ModelPrincipal;
  /**
   * Access policy. Default: tenant-scope semantics with the principal as its
   * own only subject — a single-owner host has no cross-account membership to
   * resolve. Compositions that later grow shared resources inject their own.
   */
  readonly policy?: ModelAccessPolicy;
  /** Extra subjects for the default policy (ignored when `policy` is given). */
  readonly subjects?: (principal: ModelPrincipal) => Promise<readonly ModelPrincipal[]>;
  /**
   * Local tool capabilities. Default: NONE — the target is model-only this
   * slice, which is exactly what `canExecute` will report. Local tools arrive
   * with the E-phase execution subset, never silently.
   */
  readonly capabilities?: readonly ToolCapability[];
  /** Target id (default 'personal-local-model'). */
  readonly id?: string;
  /** Optional dispatch-client passthroughs, same meanings as on the API side. */
  readonly contextBudget?: ContextBudgetPolicy;
  readonly readMedia?: ModelMediaReader;
  readonly requireInvocation?: boolean;
  readonly validateInput?: DispatchModelClientDeps['validateInput'];
  readonly writeOutput?: ModelOutputWriter;
  readonly onQuota?: DispatchModelClientDeps['onQuota'];
  readonly wrap?: DispatchModelClientDeps['wrap'];
}

export function createPersonalLocalModelClient(
  options: PersonalLocalModelTargetOptions
): ModelClient {
  const policy =
    options.policy ??
    new PersonalLocalModelAccessPolicy(
      options.store,
      options.subjects ?? (async (principal) => [principal])
    );
  // Mirror the API's resolveDefaultModelId: a null resolution is an error,
  // never a silent substitution — an unavailable configured default must not
  // select a different (possibly pricier) model.
  const resolveDefaultIdentifier = async (
    store: ModelCatalogStore,
    principal: ModelPrincipal
  ): Promise<string> => {
    const identifier = await resolveDefaultModelIdentifier(store, policy, principal);
    if (!identifier) throw new Error('No authorized default model');
    return identifier;
  };
  const deps = {
    store: options.store,
    policy,
    credentials: options.credentials,
    fallbackPrincipal: options.principal,
    ...(options.requireInvocation ? { requireInvocation: true } : {}),
    resolveDefaultIdentifier,
    ...(options.contextBudget ? { contextBudget: options.contextBudget } : {}),
    ...(options.readMedia ? { readMedia: options.readMedia } : {}),
    // The local bound client can validate extracted text without rereading its
    // bytes. The outer guard below also protects composed remote clients.
    ...(options.validateInput ? { validateInput: options.validateInput } : {}),
    ...(options.writeOutput ? { writeOutput: options.writeOutput } : {}),
    ...(options.onQuota ? { onQuota: options.onQuota } : {}),
    ...(options.wrap ? { wrap: options.wrap } : {})
  };
  const client = options.governance
    ? (() => {
        if (!options.governedClient)
          throw new Error(
            'personal-local governance requires the governed dispatch-client factory (model-governance is Node-only; portable hosts cannot supply quota/usage governance)'
          );
        return options.governedClient({ ...deps, ...options.governance });
      })()
    : createDispatchModelClient(deps);
  const composed = options.composeClient
    ? options.composeClient(client, options.governance)
    : client;
  return withModelInputValidation(composed, {
    fallbackPrincipal: options.principal,
    ...(options.requireInvocation ? { requireInvocation: true } : {}),
    ...(options.validateInput ? { validateInput: options.validateInput } : {})
  });
}

export function createPersonalLocalModelTarget(
  options: PersonalLocalModelTargetOptions
): ExecutionTarget {
  return new LocalTrustedTarget(
    createPersonalLocalModelClient({ ...options, requireInvocation: true }),
    [...(options.capabilities ?? [])],
    options.id ?? 'personal-local-model'
  );
}

/** What the pump needs from the run service; AgentRunService satisfies it. */
export interface PersonalLocalExecutionPumpService {
  recover(limit?: number): Promise<number>;
  dispatchReady(limit?: number): Promise<number>;
}

export interface PersonalLocalExecutionPumpOptions {
  readonly service: PersonalLocalExecutionPumpService;
  /**
   * Session-scheduler lane (二十二轮): runs FIRST in every pass, before
   * recover and dispatchReady. The scheduler's queue claim submits the run
   * whose model-call intents the SAME pass can then dispatch — one
   * single-flight loop owns claim→submit→claim-intent→execute end to end,
   * exactly as the API's pump drives its lanes in one tick. A failure here is
   * fault-isolated like the others: durable facts stay queued for the next
   * pass. Absent = no session lane (a delegation-only host).
   */
  readonly schedule?: () => Promise<unknown>;
  /** Tick interval (default 5000ms — the API floor; derive from the lease TTL). */
  readonly intervalMs?: number;
  /**
   * Pass-reporting hook. A pass is fault-isolated: a failed schedule, recover
   * or dispatch pass is reported and the next tick retries — the same
   * convergence the API pump provides (claims are CAS-guarded, idempotency
   * keys are durable, so a retry can never double-execute). The hook must
   * not throw (the API records to the monitor, the worker logs); the default
   * is a no-op because this package owns no diagnostics sink.
   */
  readonly onError?: (error: unknown, phase: 'schedule' | 'recover' | 'dispatch') => void;
  /** Detach the timer from the event loop (default true, matching both
   * existing pumps; a host that must not exit while only the pump remains
   * passes false). */
  readonly unref?: boolean;
}

export interface PersonalLocalExecutionPump {
  /** Immediate single-flight pass (submission/delegation-admit/recovery hook). */
  kick(): void;
  /** Start interval ticks; idempotent. */
  start(): void;
  /** Suspend ticks and kicks, draining the current pass; resume is explicit. */
  pause(): Promise<void>;
  /** Reopen kicks after pause; start() independently rearms interval ticks. */
  resume(): void;
  /** Stop ticks and wait out any in-flight pass. */
  stop(): Promise<void>;
}

export function createPersonalLocalExecutionPump(
  options: PersonalLocalExecutionPumpOptions
): PersonalLocalExecutionPump {
  const intervalMs = Math.max(1, Math.floor(options.intervalMs ?? 5_000));
  const onError = options.onError ?? (() => undefined);
  let ticking = false;
  let again = false;
  let closed = false;
  let paused = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let settled: Promise<void> = Promise.resolve();
  const report = (error: unknown, phase: 'schedule' | 'recover' | 'dispatch'): void => {
    try {
      onError(error, phase);
    } catch {
      // A reporting hook that throws is a composition bug; losing one report
      // must not turn the pass into an unhandled rejection or kill the loop.
    }
  };
  const runPass = async (): Promise<void> => {
    // Fault isolation per phase: a schedule failure must not hide a
    // dispatchable outbox behind it, a recover failure must not hide one
    // either, and none of them may kill the loop.
    if (options.schedule) {
      try {
        await options.schedule();
      } catch (error) {
        report(error, 'schedule');
      }
    }
    try {
      await options.service.recover();
    } catch (error) {
      report(error, 'recover');
    }
    try {
      await options.service.dispatchReady();
    } catch (error) {
      report(error, 'dispatch');
    }
  };
  const kick = (): void => {
    if (closed || paused) return;
    if (ticking) {
      again = true;
      return;
    }
    ticking = true;
    settled = (async () => {
      try {
        do {
          again = false;
          await runPass();
        } while (again && !closed && !paused);
      } finally {
        ticking = false;
      }
    })();
  };
  return {
    kick,
    start() {
      if (closed || paused || timer) return;
      timer = setInterval(kick, intervalMs);
      if (options.unref !== false) timer.unref();
    },
    async pause() {
      paused = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await settled;
    },
    resume() {
      if (!closed) paused = false;
    },
    async stop() {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await settled;
    }
  };
}

/**
 * 3. `createPersonalLocalSessionPreviewPort` — US06 transient preview
 *    publication for the personal-local lane, mirrored decision-for-decision
 *    from the API's inline adapter (app.ts sessionPreviewPort): the port
 *    resolves each run's Product Session binding from the run row (cached —
 *    a binding is immutable) and DROPS frames for unbound runs, because
 *    preview is opt-in by binding, never fabricated. Everything is
 *    fire-and-forget with a total catch: frames are droppable by contract,
 *    the publisher must never fail a dispatch, and the durable assistant
 *    item the run ledger writes at settlement is what corrects the tail.
 *
 *    The hub itself stays composition-owned: a personal-local host is single
 *    process, so the plain `SessionPreviewHub` from
 *    `@keeco/plugins/sessions` is enough (the API's
 *    SharedSessionPreviewHub subclass only adds cross-process Redis relay).
 *    The composition hands the hub to BOTH this port (publish side) and the
 *    host's session read route (subscribe side) — one hub, one channel.
 */
export interface PersonalLocalSessionPreviewOptions {
  /** The publish side of the host's preview hub. */
  readonly hub: { publish(frame: SessionPreviewFrame): void };
  /** Run facts (SqliteRunStore satisfies this structurally). */
  readonly runs: Pick<RunStore, 'getRun'>;
  /**
   * Binding-cache capacity (default 8192, the API adapter's bound). Exceeding
   * it clears the whole cache — a cleared entry just re-resolves on its next
   * frame; bindings are immutable, so there is nothing to invalidate.
   */
  readonly cacheCapacity?: number;
}

export function createPersonalLocalSessionPreviewPort(
  options: PersonalLocalSessionPreviewOptions
): SessionPreviewPort {
  const capacity = options.cacheCapacity ?? 8192;
  const bindings = new Map<string, string | null>();
  return {
    publish(frame) {
      void (async () => {
        try {
          let sessionId = bindings.get(frame.runId);
          if (sessionId === undefined) {
            const run = await options.runs.getRun(frame.runId);
            sessionId = run?.sessionId ?? null;
            if (bindings.size > capacity) bindings.clear();
            bindings.set(frame.runId, sessionId);
          }
          if (sessionId === null) return;
          options.hub.publish({
            sessionId,
            runId: frame.runId,
            itemId: frame.itemId,
            ...(frame.anchorItemId ? { anchorItemId: frame.anchorItemId } : {}),
            attemptId: frame.attemptId,
            streamEpoch: frame.streamEpoch,
            chunkIndex: frame.chunkIndex,
            ...(frame.contentKind !== undefined ? { contentKind: frame.contentKind } : {}),
            ...(frame.toolName ? { toolName: frame.toolName.slice(0, 200) } : {}),
            ...(frame.modelRetry !== undefined ? { modelRetry: frame.modelRetry } : {}),
            ...(frame.modelThinking !== undefined ? { modelThinking: frame.modelThinking } : {}),
            delta: frame.delta
          });
        } catch {
          // Preview is droppable by contract — a lookup failure costs at
          // most one transient frame, never a dispatch.
        }
      })();
    }
  };
}
