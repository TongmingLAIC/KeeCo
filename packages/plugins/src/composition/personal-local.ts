import type { LocalOwnerStoreOptions } from '@keeco/identity';
import type { SqliteDatabase } from '@keeco/storage/local';
import { pluginResourceRegistration } from './plugin-resources.js';
import { deviceOwnerRegistration } from '@keeco/plugin-platform/composition';
import type { Context, Plugin } from '@keeco/cordis';
import {
  AgentRunService,
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  type ExecutionTarget,
  type ExecutionPrincipal,
  type RunScope,
  type SubmissionResolver,
  type DispatchRevalidator,
  type ExecutionInstructionProvider,
  type CallDecisionPolicy
} from '@keeco/agent-runtime';
import type { GraphExecutionPort } from '@keeco/agent-runtime/graph';
import type { RunSubmit } from '@keeco/contracts';
import {
  SqlModelCatalogStore,
  openSqliteModelCatalogStore,
  SqlModelPublicationRevisionStore,
  type CatalogOwnerResolver
} from '@keeco/model-gateway';
import {
  createAgentRunDelegationExecution,
  LocalSessionAdmission,
  SqlAdmissionRunPort,
  SqlSessionDelegationStore,
  sqliteProjects,
  migrateSqliteProjects,
  openSqliteSessionResourceStore,
  type SqlSessionResourceStore,
  openSqliteSessionStore,
  type SqlSessionStore,
  type RemoteDelegationExecutionPort,
  type SessionAdmissionRunPort,
  type SessionExecutionPort,
  type SessionSqliteDatabase
} from '@keeco/session';
import {
  applySessionDelegationSchema,
  applyModelPublicationRevisionSchema
} from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  createCompositionPlugin,
  createCompositionRevision
} from '@keeco/plugin-platform/composition/portable';
import { personalLocalProfile, type CompositionEntry } from './profiles/index.js';
import { sqliteOwnerRegistration } from '@keeco/plugin-platform/composition';
import type { PluginRegistration } from './mount.js';

/**
 * Personal-local composition (edge-cloud stage A, interfaces.md §7): the
 * desktop/local host's data slice over the single SQLite owner. The A1 shape
 * mounts storage + session data adapters with honest no-ledger run ports —
 * drafts and pending input persist, submissions are refused, never accepted.
 * The A2 slice swaps the run ports for the real SQLite ledger and adds
 * the model catalog rows. One composition, one owner, no second registry.
 */

export interface PersonalLocalSessionServices {
  readonly store: SqlSessionStore;
  readonly admission: LocalSessionAdmission;
  readonly resources: SqlSessionResourceStore;
  /** EC-06a first slice: durable local delegation storage. */
  readonly delegations: SqlSessionDelegationStore;
}

export interface PersonalLocalModelCatalogServices {
  readonly catalog: SqlModelCatalogStore;
  readonly revisions: SqlModelPublicationRevisionStore;
}

/**
 * A2 run ledger (A04 request 9, rounds 5/10/11): the agent-runtime domain over
 * the SAME SQLite owner — its tables back session run binding and the real admission port,
 * and the delegation execution seam binds `AgentRunService.submit` above it.
 * `agent()` is lazy because the run scope needs the host's singleton actor,
 * which exists only after first bootstrap: it answers null until then, and
 * the execution seam turns that into the designed `missing_service` refusal
 * (⇒ unavailable ⇒ durable `execution_unavailable`, never a fake accept).
 */
export interface PersonalLocalRunLedgerServices {
  readonly store: SqliteRunStore;
  readonly execution: RemoteDelegationExecutionPort;
  agent(): Promise<AgentRunService | null>;
}

declare module '@keeco/cordis' {
  interface Context {
    personalLocalSessions: PersonalLocalSessionServices;
    personalLocalModelCatalog: PersonalLocalModelCatalogServices;
    personalLocalRuns?: PersonalLocalRunLedgerServices;
  }
}

/**
 * A1 admission run port. Every value is a TRUE statement about a host without
 * a run ledger: nothing is live, no run exists, execution is not owned here.
 * `ownsExecution=false` keeps submission an honest refusal
 * (execution_service_conflict) instead of parking a fake accepted input.
 */
export class UnavailableSessionAdmissionRunPort implements SessionAdmissionRunPort {
  async ownsExecution(): Promise<boolean> {
    return false;
  }
  async tryAdoptExecution(): Promise<boolean> {
    return false;
  }
  async liveRootExists(): Promise<boolean> {
    return false;
  }
  async targetRun(): Promise<null> {
    return null;
  }
  async liveRunIds(): Promise<string[]> {
    return [];
  }
  async latestMainlineStatus(): Promise<null> {
    return null;
  }
  async liveRootRun(): Promise<null> {
    return null;
  }
  async mainlineRun(): Promise<null> {
    return null;
  }
  async liveRuns(): Promise<string[]> {
    return [];
  }
  async inputRun(): Promise<null> {
    return null;
  }
  async sessionHasLiveRuns(): Promise<boolean> {
    return false;
  }
}

/** A belt-and-braces execution port: admission never accepts in A1, so this
 * port only fires if a caller bypasses admission — it refuses there too. */
export class UnavailableSessionExecutionPort implements SessionExecutionPort {
  async preflight(): Promise<{ ok: false; reason: string }> {
    return { ok: false, reason: 'capability_unavailable:execution' };
  }
  async submitRun(): Promise<{ outcome: 'refused'; reason: string }> {
    return { outcome: 'refused', reason: 'capability_unavailable:execution' };
  }
  async cancelRun(): Promise<boolean> {
    return false;
  }
  async runStatus(): Promise<null> {
    return null;
  }
}

/** The A1 defaults together; A2 replaces them with real ledger-backed ports. */
export function unavailableSessionRunPorts(): {
  admission: SessionAdmissionRunPort;
  execution: SessionExecutionPort;
} {
  return {
    admission: new UnavailableSessionAdmissionRunPort(),
    execution: new UnavailableSessionExecutionPort()
  };
}

export interface PersonalLocalRunPorts {
  readonly admission: SessionAdmissionRunPort;
}

export interface PersonalLocalPluginOptions {
  readonly localOwner?: LocalOwnerStoreOptions;
  /** Runs under the SQLite owner lock before any domain can change its schema. */
  readonly beforeDatabaseMigrations?: (db: SqliteDatabase) => Promise<void>;
  /** A1 default: honest no-ledger ports. A2: ports over the SQLite run ledger. */
  readonly runPorts?: PersonalLocalRunPorts;
  /**
   * A2 switch (A04 request 9, rounds 10/11): compose the REAL ledger port
   * over this owner's SQLite database — `SqlAdmissionRunPort` for
   * admission CAS. Ignored when runPorts is given explicitly (the host stays
   * in charge of its own ports).
   */
  readonly admissionRuns?: boolean;
  /** The local entry mounted a real persistent harness generation. */
  readonly harnessExecution?: boolean;
  /**
   * Run scope for the A2 ledger's `AgentRunService` (delegation orders and
   * session submissions land under it — `principalScope` stays off, so the
   * service scope is the host's singleton actor). Called lazily on first
   * submission; null keeps the service uncomposed and every submit refused
   * `missing_service`. Required for a working `admissionRuns` composition;
   * without it the ledger mounts but nothing can honestly run.
   */
  readonly runScope?: () => Promise<RunScope | null>;
  /** Trusted local owner after the delegation transport has authorized the device. */
  readonly delegationPrincipal?: () => Promise<ExecutionPrincipal | null>;
  /**
   * A2 model-target binding (user priority ④, 2026-10-18): a LAZY
   * ExecutionTarget accessor the ledger's AgentRunService mounts as its
   * only target. Called on the same first-submission path as `runScope`;
   * null keeps the service targetless and every model-call intent pending —
   * never a fabricated result. The host builds it from
   * execution-plane's `createPersonalLocalModelTarget` (its ModelClient
   * re-resolves model→route→provider→baseUrl+sealed credential per
   * generate, so rotation is absorbed and a drifted provider refuses with
   * zero requests). Absent ⇒ `targets: []`, exactly the pre-binding honest
   * shape.
   */
  readonly modelTarget?: () => Promise<ExecutionTarget | null>;
  /** Same host-owned tool instances used by the submission authority. */
  readonly toolTargets?: () => readonly ExecutionTarget[];
  /** Answers for tool calls in the admission run loop; the host composes it from its permission policy. */
  readonly approvalPolicy?: CallDecisionPolicy;
  readonly graph?: () => GraphExecutionPort | null;
  /**
   * A04 request 15a (A2 session execution lane, 2026-10-18): LAZY factory for
   * the ledger AgentRunService's `resolver` — a real ExecutionBindingAuthority
   * over the host's own facts (the entry composes it from
   * execution-plane's `createPersonalLocalSubmissionResolver`). Called exactly
   * once, on the same first-submission path as `modelTarget`, and handed the
   * SAME target instance the service mounts plus the scope it resolved — so
   * the binding authority and the dispatcher can never disagree about
   * capabilities or about who may use a model. A null answer (or an absent
   * option — an A1 host, or a host without the model slice) keeps the service
   * resolver-less: the documented trusted-local profile where submits carry
   * no binding and convergence happens at dispatch, exactly as before this
   * seam existed.
   */
  readonly submissionResolver?: (deps: {
    readonly target: ExecutionTarget;
    readonly scope: RunScope;
  }) => Promise<
    (SubmissionResolver & Partial<DispatchRevalidator & ExecutionInstructionProvider>) | null
  >;
  /**
   * A04 request 18 wake seam (2026-10-18): fired by the delegation execution
   * after every durable submit (created AND duplicate), best-effort. The
   * entry wires it to the execution pump's kick and the bridge router's
   * route — never awaited, never allowed to fail the admit.
   */
  readonly onSubmitted?: (runId: string) => void;
  /** Wake Session convergence after an attempt and its graph transition commit. */
  readonly onDispatchSettled?: () => void;
  /** A2 slice: mount the model catalog and publication revision stores. */
  readonly modelCatalog?: boolean;
  /** A02 account resolution for per-account model preferences. */
  readonly catalogAccounts?: CatalogOwnerResolver;
}

/**
 * The personal-local registrations for a runtime-level mountAll (the local
 * entry resolves ONE profile — platform + personal-local — and mounts these
 * beside the foundation trio). Array order is MOUNT order: the storage owner
 * mounts first so reverse-order disposal closes the database after its
 * borrowers (adapters dispose before the owner, interfaces.md §6).
 */
export function personalLocalRegistrations(
  filename: string,
  options: PersonalLocalPluginOptions = {}
): (PluginRegistration & { readonly id: string })[] {
  const registrations: (PluginRegistration & { readonly id: string })[] = [
    {
      ...sqliteOwnerRegistration(filename, options.beforeDatabaseMigrations),
      id: 'personal-local-storage'
    },
    { ...pluginResourceRegistration({ sqlite: true }), id: 'keeco-plugin-resources' },
    ...(options.localOwner
      ? [{ ...deviceOwnerRegistration(options.localOwner), id: 'keeco-identity-device' }]
      : []),
    ...(options.admissionRuns === true
      ? ([
          {
            name: '@keeco/personal-local-runs',
            id: 'personal-local-runs',
            plugin: {
              name: 'keeco-personal-local-runs',
              inject: ['sqliteDatabase', 'agentContext'],
              provide: ['personalLocalRuns'],
              async apply(ctx: Context) {
                // The agent-runtime domain (agent_runs + the v1 one-live-root
                // partial unique index) over the single owner — opened BEFORE
                // the sessions registration's real ports can ever be queried.
                const store = await SqliteRunStore.open(ctx.sqliteDatabase, {
                  sessions: new PgMirroringSessionLedgerQueries(ctx.sqliteDatabase)
                });
                let agent: AgentRunService | null = null;
                const resolveAgent = async (): Promise<AgentRunService | null> => {
                  if (agent) return agent;
                  const scope = options.runScope ? await options.runScope() : null;
                  if (!scope) return null;
                  // A2 model-target binding: the host's LAZY target joins the
                  // service exactly once (same lifetime as the service —
                  // credential rotation is absorbed INSIDE the client, which
                  // re-resolves per generate, so a pinned instance never
                  // outlives its authority). null/absent ⇒ targetless, and
                  // every model-call intent stays pending in the durable
                  // ledger — never a fabricated result.
                  const target =
                    options.modelTarget === undefined ? null : await options.modelTarget();
                  // A04 request 15a: the submission resolver joins the SAME
                  // service, over the SAME target instance — a binding can
                  // never seal a capability this host cannot execute.
                  // Behavior interaction (A04 二十二轮 note): with a resolver
                  // present, EVERY submit path resolves its binding at accept
                  // time — including delegation admits through the execution
                  // seam — so an empty catalog or missing credential refuses
                  // `model_unavailable` AT SUBMIT rather than converging a
                  // durable failure receipt at dispatch. Both are honest; the
                  // former is stricter and cheaper in durable rows. Hosts
                  // without the model slice keep the resolver-less shape and
                  // the old dispatch-time convergence, unchanged.
                  const resolver =
                    target !== null && options.submissionResolver !== undefined
                      ? await options.submissionResolver({ target, scope })
                      : null;
                  const graph = options.graph?.();
                  agent = new AgentRunService({
                    ...(options.onDispatchSettled
                      ? { onDispatchSettled: options.onDispatchSettled }
                      : {}),
                    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
                    ...(graph ? { graph } : {}),
                    context: ctx.agentContext,
                    store,
                    targets: [
                      ...(target === null ? [] : [target]),
                      ...(options.toolTargets?.() ?? [])
                    ],
                    ...(resolver === null ? {} : { resolver }),
                    ...(resolver?.revalidateForDispatch
                      ? {
                          revalidator: {
                            revalidateForDispatch: (claim) => resolver.revalidateForDispatch!(claim)
                          }
                        }
                      : {}),
                    ...(resolver?.instructionsFor
                      ? {
                          instructions: {
                            instructionsFor: (binding, context) =>
                              resolver.instructionsFor!(binding, context),
                            ...(resolver.referenceFor
                              ? {
                                  referenceFor: (
                                    ...args: Parameters<
                                      NonNullable<ExecutionInstructionProvider['referenceFor']>
                                    >
                                  ) => resolver.referenceFor!(...args)
                                }
                              : {})
                          }
                        }
                      : {}),
                    ...(options.harnessExecution
                      ? {
                          defaultExecutionKind: () => 'harness' as const
                        }
                      : {}),
                    authority: 'personal-local',
                    scope
                  });
                  return agent;
                };
                // Pick<AgentRunService, 'submit'>: the no-scope host answers
                // through the ledger's own missing_service refusal — the seam
                // maps that to unavailable, the facade to a durable
                // execution_unavailable receipt (the designed channel).
                const lazyService = {
                  submit: async (input: RunSubmit) => {
                    const service = await resolveAgent();
                    if (!service) {
                      return {
                        outcome: 'refused' as const,
                        reason: 'missing_service' as const,
                        message: 'No local actor yet: the run scope is unresolved'
                      };
                    }
                    return service.submit(input, {
                      principal: (await options.delegationPrincipal?.()) ?? null
                    });
                  }
                };
                const execution = createAgentRunDelegationExecution({
                  service: lazyService,
                  store,
                  // A04 request 18 (bridge-router wiring, 2026-10-18): the
                  // wake seam the execution seam has carried since A2 — the
                  // entry now fills it (pump kick + bridge route), so a
                  // durable admit converges immediately instead of waiting
                  // the pump interval. Best-effort by the seam's own
                  // contract: a throwing hook never fails an admitted order.
                  ...(options.onSubmitted === undefined ? {} : { onSubmitted: options.onSubmitted })
                });
                ctx.provide('personalLocalRuns', {
                  store,
                  execution,
                  agent: resolveAgent
                } satisfies PersonalLocalRunLedgerServices);
              }
            }
          }
        ] satisfies PluginRegistration[])
      : []),
    {
      name: '@keeco/personal-local-sessions',
      id: 'personal-local-sessions',
      plugin: {
        name: 'keeco-personal-local-sessions',
        inject: ['sqliteDatabase'],
        provide: ['personalLocalSessions'],
        async apply(ctx: Context) {
          const database: SessionSqliteDatabase = ctx.sqliteDatabase;
          const runPorts =
            options.runPorts ??
            (options.admissionRuns === true
              ? {
                  admission: new SqlAdmissionRunPort(sqliteEngine(ctx.sqliteDatabase))
                }
              : unavailableSessionRunPorts());
          const store = await openSqliteSessionStore(ctx.sqliteDatabase);
          const projects = sqliteProjects(ctx.sqliteDatabase);
          const admission = new LocalSessionAdmission(
            sqliteEngine(ctx.sqliteDatabase),
            runPorts.admission,
            projects
          );
          const delegations = new SqlSessionDelegationStore(
            sqliteEngine(ctx.sqliteDatabase),
            projects.sessionGate()
          );
          await migrateSqliteProjects(database);
          const resources = await openSqliteSessionResourceStore(ctx.sqliteDatabase);
          // Sessions-domain v2 DDL must exist first; the delegation schema
          // fail-closes (DelegationStoreUnavailableError) when the three
          // tables are missing.
          await applySessionDelegationSchema(database);
          ctx.provide('personalLocalSessions', {
            store,
            admission,
            resources,
            delegations
          } satisfies PersonalLocalSessionServices);
        }
      }
    }
  ];
  if (options.modelCatalog === true) {
    registrations.push({
      name: '@keeco/personal-local-model-catalog',
      id: 'personal-local-model-catalog',
      plugin: {
        name: 'keeco-personal-local-model-catalog',
        inject: ['sqliteDatabase'],
        provide: ['personalLocalModelCatalog'],
        async apply(ctx: Context) {
          const catalog = await openSqliteModelCatalogStore(
            ctx.sqliteDatabase,
            options.catalogAccounts
          );
          await applyModelPublicationRevisionSchema(ctx.sqliteDatabase);
          const revisions = new SqlModelPublicationRevisionStore(sqliteEngine(ctx.sqliteDatabase));
          ctx.provide('personalLocalModelCatalog', {
            catalog,
            revisions
          } satisfies PersonalLocalModelCatalogServices);
        }
      }
    });
  }
  return registrations;
}

/** Standalone preset form for hosts that mount the slice as one plugin. */
export function createPersonalLocalPlugin(
  filename: string,
  options: PersonalLocalPluginOptions = {}
): Plugin {
  const mountCatalog = options.modelCatalog === true;
  // The preset form mounts ONLY profile rows (createCompositionPlugin looks
  // registrations up by profile entry), so the A2 runs row must join the
  // revision when the switch is on — before the sessions row it backs. The
  // frozen three-row profile constant itself is untouched (A1 default).
  const baseEntries: CompositionEntry[] = personalLocalProfile.flatMap((entry) =>
    options.admissionRuns === true && entry.id === 'personal-local-sessions'
      ? [{ id: 'personal-local-runs', name: '@keeco/personal-local-runs' }, { ...entry }]
      : [{ ...entry }]
  );
  const entries: CompositionEntry[] = baseEntries.map((entry) =>
    entry.id === 'personal-local-model-catalog' && !mountCatalog
      ? { ...entry, disabled: true }
      : { ...entry }
  );
  return createCompositionPlugin(
    createCompositionRevision('personal-local', entries),
    personalLocalRegistrations(filename, options)
  );
}
