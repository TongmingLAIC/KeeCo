import { createDecisionSupervisor } from '@keeco/monitor';
import { followSystemOneControl } from './system-one.js';
import { executionCapacity } from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import {
  AgentRunService,
  AnthropicMessagesModelAdapter,
  InMemoryRunStore,
  IsolatedProcessTarget,
  OpenAIChatModelAdapter,
  PgRunStore,
  runMatchesComposition,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  createOsIsolatedAgentHost,
  createRunHistoryReader,
  type CredentialInjector,
  type IsolationProfileRequest,
  type ModelClient,
  type OsIsolatedAgentHostPort,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import {
  assembleExecutionTargets,
  assembleModelClient,
  AgentRunOrchestrator,
  callDecisionFrom,
  CapabilityPermissions,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy,
  HarnessBootstrap,
  createBridgedRunRouter,
  boundRunModelOptions,
  catalogInvocationResolver,
  boundCatalogRouteRegistration,
  createBudgetPlugin,
  createGovernedDispatchModelClient,
  resolveDefaultIdentifier,
  scanBridgeRecoverableRuns,
  type BudgetHost
} from '@keeco/execution-plane';
import {
  PgRunLedgerPort,
  SqlRunToolApprovalPort,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
import { recordedResourceUses } from '@keeco/plugins/composition/recorded-results';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { SecretsBox } from '@keeco/secrets';
import { Context, type Fiber } from '@keeco/cordis';
import { createSqlRateWindows } from '@keeco/quota';
import { SqlUsageOutbox, WebUsageLedger } from '@keeco/usage';
import { PgSessionAdmission, pgSessionStore } from '@keeco/session';
import { approvalPolicy as permissionControl } from '@keeco/plugins/composition/approval-policy';
import {
  SqlModelCatalogStore,
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createAssemblyModelCapacity,
  type ModelPrincipal
} from '@keeco/model-gateway';
import {
  InMemoryAcpProtocolStore,
  SqlAcpProtocolStore,
  acpHostFromOsIsolatedPort,
  executionPrincipalFromTransport,
  type AcpAuthorizationPort,
  type AcpExternalAgentConfig,
  type AcpExternalAgentRegistry,
  type AcpProtocolStore
} from '@keeco/protocol-acp';
import { PgFairScheduler, createPool, postgresEngine } from '@keeco/storage';
import { SessionAcpProjection } from './acp-session.js';
import { createAcpServeRole, type AcpServeRole } from './acp.js';

/**
 * Production ACP CLI runtime (P25c / P07-L functional round).
 *
 * Configuration is the already-validated YAML object — this module reads
 * neither the process environment nor the disk. Isolation host construction
 * is fail-closed: unsupported platforms and memoryBytes-class requests are
 * refused by `createOsIsolatedAgentHost`, never caught and downgraded.
 */

export const ACP_CLI_USAGE =
  'Usage: acp serve [--config file]\n' +
  '       acp connect --peer <peerId> [--config file] [--cwd <absolute path>] [--set-config <id> --value <value>]\n' +
  '       acp connect --peer <peerId> --configuration-history <sessionId> [--config file]\n' +
  '  serve   Agent role over process stdio (stdout = protocol only)\n' +
  '  connect spawn one approved untrusted peer through the OS-isolated host';

export function acpAuthorizationPort(): AcpAuthorizationPort {
  return {
    async authenticate() {
      // C4: metadata never resolves a principal. The host-minted admission
      // handle is the only trusted path for `acp serve`.
      return null;
    },
    async authorize() {
      return { allowed: true };
    },
    executionPrincipalOf: executionPrincipalFromTransport
  };
}

export function modelClientFromConfig(config: AppConfig): ModelClient {
  return assembleModelClient(
    { governed: null, configuredProvider: config.models?.default ?? null },
    {
      anthropic: AnthropicMessagesModelAdapter,
      openai: OpenAIChatModelAdapter
    }
  );
}

function yamlCredentialInjector(values: Readonly<Record<string, string>>): CredentialInjector {
  return {
    async resolve(names) {
      const out: Record<string, string> = {};
      for (const name of names) {
        const value = values[name];
        if (value === undefined || value.length === 0)
          throw new Error(`isolation credential ${name} has no configured value`);
        out[name] = value;
      }
      return out;
    }
  };
}

export function isolationProfileFromConfig(
  isolation: NonNullable<NonNullable<AppConfig['acp']>['isolation']>
): IsolationProfileRequest {
  const limits = isolation.limits;
  const hasLimits =
    limits.cpuSeconds !== undefined ||
    limits.wallClockMs !== undefined ||
    limits.maxProcesses !== undefined;
  return {
    id: STDIO_PROFILE_ID,
    version: STDIO_PROFILE_VERSION,
    network: isolation.network === 'none' ? 'none' : { egress: isolation.network.egress },
    ...(hasLimits
      ? {
          limits: {
            ...(limits.cpuSeconds !== undefined ? { cpuSeconds: limits.cpuSeconds } : {}),
            ...(limits.wallClockMs !== undefined ? { wallClockMs: limits.wallClockMs } : {}),
            ...(limits.maxProcesses !== undefined ? { maxProcesses: limits.maxProcesses } : {})
          }
        }
      : {})
  };
}

export function createIsolationHostFromConfig(
  config: AppConfig,
  options: { onStderr?: (line: string) => void } = {}
): OsIsolatedAgentHostPort {
  const isolation = config.acp?.isolation;
  if (!isolation) {
    throw new Error(
      'Configure acp.isolation in YAML before spawning an untrusted ACP peer (OS isolation is required; a same-user subprocess is not a security boundary)'
    );
  }
  const credentialRefs = isolation.credentialRefs;
  return createOsIsolatedAgentHost({
    principal: {
      tenantId: config.runtime.tenantId,
      workspaceId: config.runtime.workspaceId,
      subject: `cli-acp:${config.acp?.serve?.subject.id ?? 'operator'}`,
      connectionId: 'cli-acp-host'
    },
    workspace: {
      root: isolation.workspaceRoot,
      ...(isolation.extraReadRoots.length > 0 ? { extraReadRoots: isolation.extraReadRoots } : {}),
      ...(isolation.extraWriteRoots.length > 0
        ? { extraWriteRoots: isolation.extraWriteRoots }
        : {})
    },
    profile: isolationProfileFromConfig(isolation),
    ...(credentialRefs.length > 0
      ? {
          credentialRefs,
          credentials: yamlCredentialInjector(isolation.credentials)
        }
      : {}),
    ...(isolation.allowedEnvKeys.length > 0 ? { allowedEnvKeys: isolation.allowedEnvKeys } : {}),
    ...(isolation.denyReadPaths.length > 0 ? { denyReadPaths: isolation.denyReadPaths } : {}),
    ...(options.onStderr ? { onStderr: options.onStderr } : {})
  });
}

export function peerRegistryFromConfig(config: AppConfig): AcpExternalAgentRegistry {
  const isolation = config.acp?.isolation ?? null;
  const peers: readonly AcpExternalAgentConfig[] = (config.acp?.peers ?? []).map((peer) => ({
    peerId: peer.peerId,
    name: peer.name,
    command: peer.command,
    args: peer.args,
    ...(Object.keys(peer.env).length > 0 ? { env: peer.env } : {}),
    ...(peer.cwd !== undefined ? { cwd: peer.cwd } : {}),
    trust: peer.trust,
    ...(isolation
      ? {
          isolation: {
            workspaceRoot: isolation.workspaceRoot,
            ...(isolation.extraReadRoots.length > 0
              ? { extraReadRoots: isolation.extraReadRoots }
              : {}),
            ...(isolation.extraWriteRoots.length > 0
              ? { extraWriteRoots: isolation.extraWriteRoots }
              : {}),
            ...(isolation.credentialRefs.length > 0
              ? { credentialRefs: isolation.credentialRefs }
              : {}),
            ...(isolation.denyReadPaths.length > 0
              ? { denyReadPaths: isolation.denyReadPaths }
              : {})
          }
        }
      : {})
  }));
  return {
    async get(peerId) {
      return peers.find((peer) => peer.peerId === peerId) ?? null;
    },
    async list() {
      return [...peers];
    }
  };
}

export interface AcpCliStores {
  readonly runStore: RunStore;
  readonly protocolStore: AcpProtocolStore;
  readonly pool: ReturnType<typeof createPool> | null;
}

export function createAcpCliStores(config: AppConfig, onLost: () => void): AcpCliStores {
  if (!config.database) {
    return {
      runStore: new InMemoryRunStore(),
      protocolStore: new InMemoryAcpProtocolStore(),
      pool: null
    };
  }
  const pool = createPool(config.database, onLost, config.runtime.authority);
  return {
    runStore: new PgRunStore(pool, undefined, recordedResourceUses),
    protocolStore: new SqlAcpProtocolStore(postgresEngine(pool, { detached: true })),
    pool
  };
}

export interface AcpCliRuntime {
  readonly serve: AcpServeRole;
  readonly runService: AgentRunService;
  readonly stores: AcpCliStores;
  readonly isolationHost: OsIsolatedAgentHostPort | null;
  /** Unified DSH host owner for the ACP role. */
  readonly harness: HarnessBootstrap;
  /**
   * B08 pilot: the run-path decision point. Null without a database —
   * every run then stays on the legacy loop. When a generation is mounted
   * and the publication matches, run submission routes through
   * selectOrCreate onto the bridge's single loop (I-12).
   */
  readonly orchestrator: AgentRunOrchestrator | null;
  /**
   * B08 session routing after a durable accept: the run's own
   * sealed composition is the routing authority. Null when no orchestrator
   * was assembled (every run then stays legacy).
   */
  readonly routeRun:
    | ((run: {
        readonly id: string;
        readonly tenantId: string;
      }) => Promise<'bridge' | 'legacy' | 'unrouted'>)
    | null;
  close(): Promise<void>;
}

export async function createAcpCliRuntime(
  config: AppConfig,
  options: { diagnostics?: (line: string) => void; stores?: AcpCliStores } = {}
): Promise<AcpCliRuntime> {
  const serveConfig = config.acp?.serve;
  if (!serveConfig) {
    throw new Error(
      'Configure acp.serve in YAML before `acp serve` (subject, agentInfo); a local process is not a principal'
    );
  }
  const diagnostics = options.diagnostics ?? (() => undefined);
  const stores =
    options.stores ?? createAcpCliStores(config, () => diagnostics('database connection lost'));
  const sandbox = config.sandbox
    ? new IsolatedProcessTarget({
        tools: config.sandbox.tools,
        timeoutMs: config.sandbox.timeoutMs,
        isolation: config.sandbox.isolation,
        readyTimeoutMs: config.sandbox.readyTimeoutMs,
        maxOutputBytes: config.sandbox.maxOutputBytes,
        denyReadPaths: config.sandbox.denyReadPaths,
        id: 'isolated-sandbox'
      })
    : null;
  // B01: the ACP entry joins the unified assembly — same canonical target
  // order as API and Worker, no protocol bypass — and owns a harness
  // bootstrap for its role so shutdown drains through one host.
  // F01: the harness is constructed AFTER the stores here, so the
  // production session-persistence backend rides the constructor — every
  // generation this entry mounts persists through the same database-backed
  // plugin as the API and the published worker. Without a pool there is
  // nothing to attach: bridged runs then refuse.
  const context = new Context();
  const harness = new HarnessBootstrap({
    decisionSupervisor: createDecisionSupervisor(),
    role: 'acp',
    lifecycleOwner: context,
    ownerId: config.runtime.workerId,
    ...(stores.pool
      ? {
          sessionPersistence: createSessionPersistencePlugin({
            engine: postgresEngine(stores.pool, { detached: true }),
            ownership: 'mapping-lease'
          })
        }
      : {})
  });
  const refreshSystemOne = stores.pool
    ? await followSystemOneControl(harness, stores.pool, config.runtime.workspaceId)
    : undefined;
  // B08 pilot: the single decision point for this entry's runs. Pool-backed
  // deployments get the durable ledger (intents/receipts in
  // agent_call_correlations, fenced writer leases in agent_session_mappings);
  // without a pool the orchestrator stays null and every run keeps the
  // legacy loop — explicit either/or, never both (I-12).
  const acpLedger = stores.pool
    ? new PgRunLedgerPort(stores.pool, {
        canCommitResource,
        resourceUses: recordedResourceUses,
        leaseMs: 30_000
      })
    : null;
  // P11/V94 (审批继续): durable bridged tool approvals — same pool gate as
  // the ledger; the bridge mounts the approval service on the generation so
  // ACP-served asks persist and remain decidable across restarts.
  const acpToolApprovals = stores.pool
    ? new SqlRunToolApprovalPort(postgresEngine(stores.pool))
    : null;
  const orchestrator =
    stores.pool && acpLedger
      ? new AgentRunOrchestrator({
          executionSlots: executionCapacity(
            config.runtime.authority,
            config.runtime.maxConcurrentAttempts + (config.runtime.maxConcurrentDebugAttempts ?? 1)
          ),
          bootstrap: harness,
          ledger: acpLedger,
          ...(acpToolApprovals
            ? {
                approvals: {
                  port: acpToolApprovals,
                  policy: createRunToolApprovalPolicy(
                    new PgRunStore(stores.pool),
                    sessionOwnershipPolicy({
                      runs: new PgRunStore(stores.pool),
                      engine: postgresEngine(stores.pool, { detached: true })
                    }),
                    new CapabilityPermissions(stores.pool, harness.capabilityCatalog.list),
                    permissionControl
                  )
                }
              }
            : {})
        })
      : null;
  // P11/V95 — governed model cascade, worker parity: with a pool and a
  // secrets box the ACP entry resolves models through the DATABASE catalog
  // (tenant policy, sealed credentials, tenant→personal→first-platform
  // default resolution) under quota. The YAML models.default block is the
  // explicit dev override for catalog-less environments only — never a
  // direct factory beside the catalog (no bypass, V95). P12/B04: the entry
  // now mounts the SAME budget plugin the API and worker mount — one usage
  // ledger (resilient store + outbox), one pricing resolver (the catalog
  // row), one quota guard over the same PG rate windows — so an ACP-served
  // model call is metered exactly like an API/worker call (V44: no unmetered
  // entry). Metering identity is idempotent on (tenantId, requestId) with
  // the attempt-derived request id, so a retry never double-records.
  const secretsBox = config.secrets
    ? new SecretsBox({
        ...(config.secrets.masterKey !== undefined ? { masterKey: config.secrets.masterKey } : {}),
        previousMasterKeys: config.secrets.previousMasterKeys,
        allowDevFallback: config.secrets.allowDevFallback
      })
    : null;
  const catalogStore =
    secretsBox && stores.pool
      ? new SqlModelCatalogStore(postgresEngine(stores.pool, { detached: true }), {
          preferences: { owner: 'account' }
        })
      : null;
  const catalogCredentials = secretsBox ? new ProviderCredentialResolver(secretsBox) : null;
  const modelPolicy = catalogStore ? new TenantScopeModelAccessPolicy(catalogStore) : null;
  const acpModelPrincipal: ModelPrincipal = {
    tenantId: config.runtime.tenantId,
    userId: config.runtime.workerId
  };
  // P12/B04: the budget scope lives for the runtime's lifetime and closes
  // AFTER the harness (final settlements may still meter through the pending
  // gate) and BEFORE the pool (ledger writes need the connection).
  let acpBudget: { host: BudgetHost; fiber: Fiber } | null = null;
  let governedClient: ModelClient | null = null;
  if (catalogStore && catalogCredentials && modelPolicy && stores.pool) {
    const pool = stores.pool;
    const catalog = catalogStore;
    const budgetScope = context.isolate('budget');
    const budgetFiber = budgetScope.plugin(
      createBudgetPlugin({
        windows: createSqlRateWindows(
          postgresEngine(pool, { detached: true }),
          new PgFairScheduler(pool)
        ),
        usage: {
          store: new WebUsageLedger(pool),
          outbox: new SqlUsageOutbox(postgresEngine(pool, { detached: true }))
        },
        pricing: {
          pricingFor: async ({ tenantId, modelCatalogId }) =>
            modelCatalogId
              ? ((await catalog.getModel(tenantId, modelCatalogId))?.pricing ?? null)
              : null
        },
        onError: (message: string) => diagnostics(`budget: ${message}`)
      })
    );
    await budgetFiber;
    const budgetHost = budgetScope.budget;
    acpBudget = { host: budgetHost, fiber: budgetFiber };
    governedClient = createGovernedDispatchModelClient({
      store: catalog,
      policy: modelPolicy,
      credentials: catalogCredentials,
      fallbackPrincipal: acpModelPrincipal,
      resolveDefaultIdentifier: (store, principal) =>
        resolveDefaultIdentifier(store, principal, modelPolicy),
      quotaGuard: budgetHost.quota,
      usageMeter: budgetHost.meter,
      traceSink: null,
      onError: (message: string) => diagnostics(`governed model dispatch: ${message}`)
    });
  }
  if (catalogStore && config.models?.default)
    diagnostics(
      'model.yaml_override_ignored: models.default is set but the database catalog is the model authority; the YAML block is ignored'
    );
  const modelClient: ModelClient = assembleModelClient(
    {
      governed: governedClient,
      configuredProvider: catalogStore ? null : (config.models?.default ?? null)
    },
    {
      anthropic: AnthropicMessagesModelAdapter,
      openai: OpenAIChatModelAdapter
    }
  );
  // B04/C08: the tenant's catalog providers ride the harness generation's
  // governed LLM routes — native ctx.llm dispatch resolves through the SAME
  // governed client as Run calls, identity decided by the trusted
  // session→Run binding (R03.1; unmapped sessions refuse, no default-model
  // fallback). registerGovernedRoutes queues until a generation mounts, so
  // this floating registration is race-safe; failure is diagnosed, never
  // fatal to serving (an ungoverned fallback does not exist to fall to).
  if (catalogStore && stores.pool && acpLedger) {
    const pool = stores.pool;
    void (async () => {
      const providers = await catalogStore.listProviders(config.runtime.tenantId, {
        ownerUserId: null
      });
      harness.updateCatalogRoutes(
        boundCatalogRouteRegistration(
          providers,
          modelClient,
          catalogInvocationResolver({
            ledger: acpLedger,
            runs: {
              loadRunBinding: async (runId: string) => {
                const row = await pool.query<{
                  tenant_id: string;
                  workspace_id: string;
                  binding: import('@keeco/agent-runtime').ExecutionBinding | null;
                }>('SELECT tenant_id, workspace_id, binding FROM agent_runs WHERE id = $1', [
                  runId
                ]);
                const facts = row.rows[0];
                if (!facts) return null;
                return {
                  tenantId: facts.tenant_id,
                  workspaceId: facts.workspace_id,
                  binding: facts.binding
                };
              }
            }
          })
        )
      );
    })().catch((error: unknown) => {
      diagnostics(`governed LLM route registration failed: ${String(error)}`);
    });
  }
  const runService = new AgentRunService({
    store: stores.runStore,
    targets: assembleExecutionTargets({
      ...(acpBudget?.host.quota.scheduler ? { scheduler: acpBudget.host.quota.scheduler } : {}),
      // P11/V95: the governed cascade above — never the direct YAML factory
      // (modelClientFromConfig stays exported for catalog-less dev
      // assembly and tests, but serving runs no longer bypass the catalog).
      modelClient,
      sandbox
    }),
    authority: config.runtime.authority,
    scope: { tenantId: config.runtime.tenantId, workspaceId: config.runtime.workspaceId },
    workerId: config.runtime.workerId,
    leaseTtlMs: config.runtime.leaseTtlMs,
    history: createRunHistoryReader(stores.runStore),
    // Four-module separation D-1/C-1: advisory capacity facts into assembly
    // when the catalog is available; dispatch stays the budget authority.
    ...(catalogStore && modelPolicy
      ? { modelCapacity: createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy }) }
      : {}),
    approvalPolicy: callDecisionFrom(
      stores.pool
        ? createRunToolApprovalPolicy(
            new PgRunStore(stores.pool),
            sessionOwnershipPolicy({
              runs: new PgRunStore(stores.pool),
              engine: postgresEngine(stores.pool, { detached: true })
            }),
            new CapabilityPermissions(stores.pool, harness.capabilityCatalog.list),
            permissionControl
          )
        : createRunToolApprovalPolicy(
            stores.runStore,
            { waiver: async () => null },
            undefined,
            permissionControl
          )
    ),
    defaultExecutionKind: ({ binding }) =>
      orchestrator && binding?.model && harness.durableDefaultConfigured() ? 'harness' : 'legacy',
    // B08 (I-12): the legacy ledger loop serves exactly the runs the bridge
    // does NOT hold AND whose sealed identity is explicitly legacy
    // (composition.publicationId === null, R09.4). A sealed run is never
    // served here even while unrouted — it waits for a process running its
    // sealed publication.
    ...(stores.pool
      ? {
          canServeRun: (run: RunRecord) =>
            runMatchesComposition(run, null) &&
            (!orchestrator || !orchestrator.bridgedRunIds().includes(run.id))
        }
      : orchestrator
        ? {
            canServeRun: (run: { id: string }) => !orchestrator.bridgedRunIds().includes(run.id)
          }
        : {})
  });
  const router =
    orchestrator && acpLedger && stores.pool
      ? createBridgedRunRouter({
          prefix: 'acp',
          orchestrator,
          ledger: acpLedger,
          runs: stores.runStore,
          generation: () => harness.activeGeneration ?? null,
          sessionPersistence: () => harness.activeSessionPersistence(),
          canServe: ({ tenantId, workspaceId, binding, input }) =>
            tenantId === config.runtime.tenantId &&
            workspaceId === config.runtime.workspaceId &&
            (binding?.principal ?? input.principal)?.source === 'acp-stdio' &&
            !input.sessionContext &&
            !binding?.skills.length &&
            !binding?.agent &&
            !binding?.applicationInstructions?.length,
          agentOptionsOf: boundRunModelOptions,
          scanRecoverable: async (limit) => {
            const generation = harness.activeGeneration;
            if (!generation || !harness.activeSessionPersistence()) return [];
            return (
              await scanBridgeRecoverableRuns(stores.pool!, generation.publicationId, { limit })
            ).map((entry) => entry.runId);
          },
          onRoute: (runId, outcome, note) =>
            diagnostics(`acp run ${runId}: ${outcome} ${note ?? ''}`)
        })
      : null;
  const routeRun: AcpCliRuntime['routeRun'] = router
    ? async (run) => {
        await refreshSystemOne?.();
        return router.route(run.id);
      }
    : null;
  void router?.adopt().catch((error: unknown) => {
    diagnostics(`startup run adoption did not complete: ${String(error)}`);
  });
  // US11 (migration map §2, ACP half): inbound ACP editor turns project
  // into the unified Session for their conversation — pool-gated like every
  // other unified-session surface; no database = protocol facts only.
  const acpSessionProjection = stores.pool
    ? new SessionAcpProjection({
        store: pgSessionStore(stores.pool),
        admission: new PgSessionAdmission(stores.pool)
      })
    : null;
  const serve = createAcpServeRole(
    {
      agentInfo: {
        name: serveConfig.agentInfo.name,
        version: serveConfig.agentInfo.version,
        ...(serveConfig.agentInfo.title !== undefined ? { title: serveConfig.agentInfo.title } : {})
      },
      profile: { agentKey: serveConfig.agentKey, tools: serveConfig.tools, agent: null },
      admissionTtlMs: serveConfig.admissionTtlMs,
      kickExecution: () => void runService.drain(50)
    },
    {
      authorization: acpAuthorizationPort(),
      runService,
      runStore: stores.runStore,
      protocolStore: stores.protocolStore,
      history: createRunHistoryReader(stores.runStore),
      executionScope: {
        tenantId: config.runtime.tenantId,
        workspaceId: config.runtime.workspaceId
      },
      ...(routeRun ? { routeRun } : {}),
      // P11/V94: protocol cancels (session/cancel, session/close, turn
      // policy timeout) converge the local bridge loop promptly through the
      // same orchestrator hook the API's cancel route uses.
      ...(orchestrator
        ? {
            cancelBridgedRun: (runId: string) => orchestrator.cancelBridgedRun(runId)
          }
        : {}),
      ...(acpSessionProjection ? { sessionProjection: acpSessionProjection } : {}),
      observe: {
        observe: (event) => diagnostics(`acp: ${event.kind}`)
      }
    }
  );
  // P25c items 3-4 (+ US11 projection heal): restart recovery for the agent
  // role — settles ledger-bound open turns, re-submits crash-window turns
  // (claimed, never submitted) under their deterministic keys, and re-projects
  // every open turn into the unified Session idempotently. Only meaningful
  // over the persistent protocol store; fire-and-forget so assembly never
  // blocks on recovery (a failure is a diagnostic line, healed at the next
  // start — recover() itself is idempotent).
  if (stores.pool) {
    void (async () => {
      try {
        const outcome = await serve.role.recover();
        diagnostics(
          `acp recovery: resubmitted ${outcome.resubmitted}, settled ${outcome.settled}, refused ${outcome.refused}`
        );
      } catch (error) {
        diagnostics(`acp startup recovery did not complete: ${String(error)}`);
      }
    })();
  }
  const isolationHost = config.acp?.isolation
    ? createIsolationHostFromConfig(config, { onStderr: diagnostics })
    : null;
  let closing: Promise<void> | undefined;
  return {
    serve,
    runService,
    stores,
    isolationHost,
    harness,
    orchestrator,
    routeRun,
    close() {
      closing ??= (async () => {
        await serve.role.close();
        if (isolationHost?.close) await isolationHost.close();
        // Bridged runs settle before the host releases its generation (their
        // loop lives in it); then the harness closes; the budget scope drains
        // its pending meter writes next (they still need the pool); the pool
        // stays last because receipts and release records still need it
        // (B01/B08, P12/B04).
        if (orchestrator) await orchestrator.dispose();
        await harness.closeAndConfirm();
        if (acpBudget) {
          await acpBudget.host.close();
          await acpBudget.fiber.dispose();
        }
        await context.fiber.dispose();
        if (stores.pool) await stores.pool.end();
      })().catch((error) => {
        closing = undefined;
        throw error;
      });
      return closing;
    }
  };
}

export function isolationAdapterFromRuntime(runtime: AcpCliRuntime) {
  if (!runtime.isolationHost)
    throw new Error('acp.isolation is not configured; untrusted peers cannot be spawned');
  return acpHostFromOsIsolatedPort(runtime.isolationHost);
}
