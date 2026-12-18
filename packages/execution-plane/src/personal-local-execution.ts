import {
  LocalTrustedTarget,
  type ExecutionTarget,
  type ModelClient,
  type RunStore,
  type ToolCapability
} from '@keeco/agent-runtime';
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
import { createSessionPreviewPort, type SessionPreviewOptions } from './session-preview.js';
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
  readonly schedule?: () => Promise<{ readonly scanned: number } | void>;
  readonly idle?: {
    readonly maxIntervalMs: number;
    hasRunWork(): Promise<boolean>;
    nextWakeInMs(): Promise<number | null>;
  };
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
  let started = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let idleDelay = 0;
  let settled: Promise<void> = Promise.resolve();
  const report = (error: unknown, phase: 'schedule' | 'recover' | 'dispatch'): void => {
    try {
      onError(error, phase);
    } catch {
      // A reporting hook that throws is a composition bug; losing one report
      // must not turn the pass into an unhandled rejection or kill the loop.
    }
  };
  const runPass = async (): Promise<boolean> => {
    // Fault isolation per phase: a schedule failure must not hide a
    // dispatchable outbox behind it, a recover failure must not hide one
    // either, and none of them may kill the loop.
    if (options.schedule) {
      try {
        const result = await options.schedule();
        // Recovery counts only expired attempts. Zero cannot prove that a live
        // run, lease or pending outbox is absent.
        if (options.idle && result?.scanned === 0 && !(await options.idle.hasRunWork()))
          return true;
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
    return false;
  };
  const clearTimer = () => {
    if (timer === null) return;
    if (options.idle) clearTimeout(timer);
    else clearInterval(timer);
    timer = null;
  };
  const arm = (delay: number) => {
    if (!started || closed || paused) return;
    timer = options.idle
      ? setTimeout(() => {
          timer = null;
          tick();
        }, delay)
      : setInterval(tick, intervalMs);
    if (options.unref !== false) timer.unref();
  };
  const tick = (): void => {
    if (closed || paused) return;
    if (ticking) {
      again = true;
      return;
    }
    if (options.idle) clearTimer();
    ticking = true;
    settled = (async () => {
      let delay = intervalMs;
      try {
        do {
          again = false;
          const passStarted = options.idle ? Date.now() : 0;
          const idle = await runPass();
          if (options.idle && started && !again) {
            try {
              const wake = await options.idle.nextWakeInMs();
              if (!started || again) continue;
              const elapsed = Math.max(0, Date.now() - passStarted);
              idleDelay =
                idle && (wake === null || wake > 0)
                  ? Math.min(options.idle.maxIntervalMs, idleDelay * 2 || intervalMs)
                  : 0;
              delay = idleDelay || Math.max(1, intervalMs - elapsed);
              // A deadline crossed during this pass needs a prompt follow-up.
              // A goal already due at its start may be blocked by authorization.
              if (wake !== null && wake > -elapsed) delay = Math.max(1, Math.min(delay, wake));
            } catch (error) {
              report(error, 'schedule');
              idleDelay = 0;
              delay = intervalMs;
            }
          }
        } while (again && !closed && !paused);
      } finally {
        ticking = false;
        if (options.idle) arm(delay);
      }
    })();
  };
  return {
    kick() {
      idleDelay = 0;
      tick();
    },
    start() {
      if (closed || paused || started) return;
      started = true;
      if (!options.idle || !ticking) arm(intervalMs);
    },
    async pause() {
      paused = true;
      started = false;
      idleDelay = 0;
      clearTimer();
      await settled;
    },
    resume() {
      if (!closed) paused = false;
    },
    async stop() {
      closed = true;
      started = false;
      clearTimer();
      await settled;
    }
  };
}

export interface PersonalLocalSessionPreviewOptions extends Omit<
  SessionPreviewOptions,
  'readSessionId'
> {
  readonly runs: Pick<RunStore, 'getRun'>;
}

export function createPersonalLocalSessionPreviewPort({
  runs,
  ...options
}: PersonalLocalSessionPreviewOptions): SessionPreviewPort {
  return createSessionPreviewPort({
    ...options,
    readSessionId: async (runId) => (await runs.getRun(runId))?.sessionId ?? null
  });
}
