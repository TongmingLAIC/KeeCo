import {
  ExecutionBindingAuthority,
  type AgentRunService,
  type ExecutionTarget,
  type ExecutionBindingAuthorityDeps,
  type ModelAuthority,
  type RunScope
} from '@keeco/agent-runtime';
import {
  PersonalLocalModelAccessPolicy,
  type ModelAccessPolicy,
  type ModelCatalogStore,
  type ModelPrincipal,
  type ProviderCredentialResolver
} from '@keeco/model-gateway';
import type {
  SessionAdmissionStore,
  SessionDelegationStore,
  SessionService,
  SessionStore
} from '@keeco/plugins/sessions';
// model-authority.js (phase 5d): the verbatim adapter over the portable
// gateway chain — adapters.js re-exports it for existing consumers, but THAT
// module's own imports (identity's pg reads, plugin barrels) are Node-only, so
// portable closures reach the implementation here instead.
import { modelAuthorityOf } from './model-authority.js';
import {
  createPersonalLocalExecutionPump,
  type PersonalLocalExecutionPump,
  type PersonalLocalExecutionPumpOptions
} from './personal-local-execution.js';
import { SessionAdvance, type RunFactsPort } from './session-advance.js';
import { SessionScheduler } from './session-scheduler.js';
import type { SessionTitleGeneration } from './session-title-generation.js';

/**
 * Personal-local admission and scheduling reuse ExecutionBindingAuthority,
 * SessionAdvance and SessionScheduler. The host supplies its actual model,
 * identity and plugin facts; unavailable resource domains remain fail-closed.
 * The execution target selected by the host owns the shared Harness bridge.
 */

export interface PersonalLocalSubmissionResolverOptions {
  readonly sessionGuidanceVersion?: ExecutionBindingAuthorityDeps['sessionGuidanceVersion'];
  readonly sessionContinuityVersion?: ExecutionBindingAuthorityDeps['sessionContinuityVersion'];
  readonly applicationSources?: ExecutionBindingAuthorityDeps['applicationSources'];
  readonly components?: ExecutionBindingAuthorityDeps['components'];
  readonly connectionTools?: ExecutionBindingAuthorityDeps['connectionTools'];
  readonly sessionConnectors?: ExecutionBindingAuthorityDeps['sessionConnectors'];
  readonly sandbox?: ExecutionBindingAuthorityDeps['sandbox'];
  /** Same composition authority used by Web; only host-owned registrations are offered. */
  readonly sessionComposition?: ExecutionBindingAuthorityDeps['sessionComposition'];
  readonly sessionPluginContext?: ExecutionBindingAuthorityDeps['sessionPluginContext'];
  /** Host-composed authority for local and explicitly connected resources. */
  readonly modelAuthority?: ModelAuthority;
  readonly skills?: ExecutionBindingAuthorityDeps['skills'];
  readonly pluginEnabled?: ExecutionBindingAuthorityDeps['pluginEnabled'];
  readonly agents?: ExecutionBindingAuthorityDeps['agents'];
  readonly agentDebug?: ExecutionBindingAuthorityDeps['agentDebug'];
  readonly plugins?: ExecutionBindingAuthorityDeps['plugins'];
  /** The host's own catalog (personal-local: SqliteModelCatalogStore). */
  readonly catalog: ModelCatalogStore;
  /**
   * The SAME credential resolver the dispatch model target holds: the
   * authority proves a usable sealed credential at submission time and the
   * dispatch client re-resolves it per call — rotation between the two is
   * absorbed by design, never cached into the binding.
   */
  readonly credentials: ProviderCredentialResolver;
  /**
   * Access policy. Default: tenant-scope semantics with the principal as its
   * own only subject — the same default the model target uses, so submission
   * admission and dispatch resolution can never disagree about who may use a
   * model.
   */
  readonly policy?: ModelAccessPolicy;
  /** Extra subjects for the default policy (ignored when `policy` is given). */
  readonly subjects?: (principal: ModelPrincipal) => Promise<readonly ModelPrincipal[]>;
  /**
   * Account liveness over the host's identity directory (SqlIdentityStore
   * satisfies this structurally via getUser). A missing
   * or non-active account refuses — the local host never invents an alive
   * principal.
   */
  readonly identity: {
    getUser(userId: string): Promise<{ readonly status: string } | null>;
  };
  /**
   * The SAME target instances the dispatcher executes on. The authority
   * checks declared capabilities against them, so a binding can never seal a
   * tool this host cannot execute.
   */
  readonly targets: readonly ExecutionTarget[];
  /** The run service's scope (tenant/workspace this node executes in). */
  readonly scope: RunScope;
}

/**
 * The personal-local SubmissionResolver: `ExecutionBindingAuthority` composed
 * with exactly the authorities a personal host owns. Null authorities are
 * load-bearing honesty — `services: null` refuses service-kind subjects
 * (none are wired on this host), `agents`/`skills`/`plugins` null refuse unsupported installed resources.
 * Optional session composition resolves only modules actually mounted by the
 * host, including their live operation checks on inherited bindings.
 */
export function createPersonalLocalSubmissionResolver(
  options: PersonalLocalSubmissionResolverOptions
): ExecutionBindingAuthority {
  const policy =
    options.policy ??
    new PersonalLocalModelAccessPolicy(
      options.catalog,
      options.subjects ?? (async (principal) => [principal])
    );
  return new ExecutionBindingAuthority({
    sessionGuidanceVersion: options.sessionGuidanceVersion ?? 1,
    sessionContinuityVersion: options.sessionContinuityVersion,
    ...(options.sessionPluginContext ? { sessionPluginContext: options.sessionPluginContext } : {}),
    directExternalDelegation: true,
    ...(options.applicationSources ? { applicationSources: options.applicationSources } : {}),
    ...(options.components ? { components: options.components } : {}),
    ...(options.connectionTools ? { connectionTools: options.connectionTools } : {}),
    ...(options.sessionConnectors ? { sessionConnectors: options.sessionConnectors } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    account: {
      userById: (userId) => options.identity.getUser(userId)
    },
    services: null,
    agents: options.agents ?? null,
    ...(options.agentDebug ? { agentDebug: options.agentDebug } : {}),
    model: options.modelAuthority ?? modelAuthorityOf(options.catalog, policy, options.credentials),
    skills: options.skills ?? null,
    ...(options.pluginEnabled ? { pluginEnabled: options.pluginEnabled } : {}),
    plugins: options.plugins ?? null,
    ...(options.sessionComposition
      ? {
          sessionComposition: options.sessionComposition,
          sessionPlugins: async (principal, selections) =>
            (await options.sessionComposition!(principal, selections)).tools
        }
      : {}),
    targets: options.targets,
    scope: options.scope
  });
}

export interface PersonalLocalSessionLoopOptions {
  readonly currentCodingSource?: import('./session-advance.js').SessionAdvanceOptions['currentCodingSource'];
  readonly recoverRuns?: () => Promise<void>;
  readonly goals?: import('./session-advance.js').SessionAdvanceOptions['goals'];
  readonly recoverCapabilities?: () => Promise<void>;
  readonly artifacts?: import('./session-advance.js').SessionAdvanceOptions['artifacts'];
  readonly steer?: import('./session-advance.js').SessionAdvanceOptions['steer'];
  readonly steerAttachments?: import('./session-advance.js').SessionAdvanceOptions['steerAttachments'];
  /** The run service (or the composition's lazy facade over it). */
  readonly runs: Pick<AgentRunService, 'recover' | 'dispatchReady'>;
  /** The SessionService mounted with the real execution port and kick. */
  readonly service: SessionService;
  readonly admission: SessionAdmissionStore;
  readonly store: SessionStore;
  /** Run facts over the same SQLite owner (T11: createLedgerRunFactsPort). */
  readonly runFacts: RunFactsPort;
  /**
   * Delegation projection passthrough (SqlSessionDelegationStore
   * satisfies this structurally). Absent ⇒ delegation trace projection is an
   * honest no-op this composition — the durable rows stay untouched.
   */
  readonly delegations?: Pick<SessionDelegationStore, 'listDelegations'>;
  readonly titles?: Pick<SessionTitleGeneration, 'afterTurn'>;
  /** Closes plugin rows a host restart left without their release. Absent ⇒ they stay as written. */
  readonly pluginLifecycle?: import('./session-advance.js').SessionAdvanceOptions['pluginLifecycle'];
  /** Upper bound on sessions advanced per pass (SessionScheduler default 50). */
  readonly schedulerLimit?: number;
  /** Per-session fault isolation hook (durable facts stay queued on error). */
  readonly onSessionError?: (sessionId: string, error: unknown) => void;
  /** Pump tick interval (default 5000ms — derive from the lease TTL). */
  readonly intervalMs?: number;
  readonly idle?: PersonalLocalExecutionPumpOptions['idle'];
  /** Detach the timer from the event loop (default true, like both pumps). */
  readonly unref?: boolean;
  /** Pass-reporting hook; phases: schedule (the session lane), recover, dispatch. */
  readonly onError?: (error: unknown, phase: 'schedule' | 'recover' | 'dispatch') => void;
}

/**
 * The personal-local session loop: SessionAdvance + SessionScheduler driven
 * as the schedule phase of the single-flight pump. One pass owns the whole
 * lane — claim queued input → submit run (model-call intent lands in the
 * outbox) → recover crashed attempts → claim and execute the intents. The
 * Title recovery uses the same optional SessionTitleGeneration authority as
 * the other composition roots. Steer and artifact ports remain optional.
 */
export function createPersonalLocalSessionLoop(
  options: PersonalLocalSessionLoopOptions
): PersonalLocalExecutionPump & { refreshActivity: SessionAdvance['refreshActivity'] } {
  const advance = new SessionAdvance({
    ...(options.currentCodingSource ? { currentCodingSource: options.currentCodingSource } : {}),
    ...(options.goals ? { goals: options.goals } : {}),
    service: options.service,
    admission: options.admission,
    store: options.store,
    runs: options.runFacts,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.steer ? { steer: options.steer } : {}),
    ...(options.steerAttachments ? { steerAttachments: options.steerAttachments } : {}),
    ...(options.titles ? { titles: options.titles } : {}),
    ...(options.pluginLifecycle ? { pluginLifecycle: options.pluginLifecycle } : {}),
    // This loop belongs to the exclusive SQLite owner. Prior-process
    // admissions cannot still be delivering; new admissions retain grace.
    interruptedBefore: new Date(),
    ...(options.delegations ? { delegations: options.delegations } : {})
  });
  const scheduler = new SessionScheduler({
    admission: options.admission,
    advance,
    ...(options.schedulerLimit !== undefined ? { limit: options.schedulerLimit } : {}),
    ...(options.onSessionError ? { onError: options.onSessionError } : {})
  });
  const pump = createPersonalLocalExecutionPump({
    service: options.runs,
    schedule: async () => {
      let failed = false;
      for (const recover of [options.recoverRuns, options.recoverCapabilities]) {
        try {
          await recover?.();
        } catch (error) {
          failed = true;
          options.onError?.(error, 'schedule');
        }
      }
      const result = await scheduler.pump();
      return failed ? undefined : result;
    },
    ...(options.idle ? { idle: options.idle } : {}),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.unref !== false ? {} : { unref: false }),
    ...(options.onError ? { onError: options.onError } : {})
  });
  return {
    ...pump,
    refreshActivity: (scope, sessionId) => advance.refreshActivity(scope, sessionId)
  };
}
