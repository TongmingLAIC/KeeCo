import {
  StoredWorkflowGraphArtifacts,
  type WorkflowGraphArtifactPort,
  type WorkflowGraphReference
} from './workflow-graph-artifacts.js';
import { postgresEngine } from '@keeco/storage';
import { SqlWorkflowExecutionStore } from './workflow-execution-sql.js';
import type {
  WorkflowExecutionRecord,
  WorkflowExecutionStore
} from './workflow-execution-store.js';
import { GraphDriver, SandboxedGraphRuntime } from '@keeco/agent-runtime/graph';
import { WorkflowRunReconciler } from './workflow-run-reconciler.js';
import { researchCapabilities } from '@keeco/contracts';
import { workflowNodeRuns, workflowRunEvents } from './workflow-node-runs.js';
import {
  WorkflowInteractions,
  StoredWorkflowInteractions,
  projectNodeOutputs
} from './workflow-interactions.js';
import type { WorkflowSessionProjection } from './workflow-session.js';
import type { WorkflowDecision } from './strategy-decisions.js';
import type { Pool } from 'pg';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { ModelCatalogStore } from '@keeco/model-gateway';
import {
  AgentRunService,
  executionValueDigest,
  prepareToolInput,
  type BoundTool,
  type CallRecord,
  type DriverTranscriptEntry,
  ExecutionBindingAuthority,
  isLanguageProtocol,
  type AgentPinAuthority,
  type AgentRunServiceOptions,
  type ExecutionBindingAuthorityDeps,
  type ExecutionPrincipal,
  type InstalledReleaseView,
  type ResolvedModelView,
  type RunRecord,
  type RunStore,
  type TargetRequirements,
  type BoundWorkflowTask
} from '@keeco/agent-runtime';
import {
  GraphPlanError,
  validateGraphValue,
  graphSchemaRegistry,
  compileGraphPlan,
  compileSessionPlan,
  sessionPlanOutputs,
  graphNodeExecutionOwner,
  parseGraphValue,
  encodeGraphValue,
  evaluateGraphExpression,
  nextAgentStepDecision,
  hasGraphDriverState,
  type GraphDriverState,
  type GraphPortAdvanceResult,
  type GraphPortPollResult,
  type GraphExecutionPort,
  type GraphNodeRequest,
  type GraphPlan,
  type GraphValue
} from '@keeco/agent-runtime/graph';
import {
  graphWorkflowSpecSchema,
  canonicalizeWorkflowSpec,
  type AgentPlatformStore,
  type WorkflowRuntimeRevisionRecord,
  isGraphAgentSpec,
  type WorkflowSpec,
  SqlAgentPlatformStore
} from '@keeco/plugins/agents';
import type { NodeSpec } from '@keeco/contracts/graph-definition';
import type { WorkflowSubtaskRow } from './workflow-task-target.js';
import '../agent-run-plugin.js';
import '../budget-plugin.js';
import type { GraphSessionCompositionPort } from './session-plugins.js';

declare module '@keeco/cordis' {
  interface Context {
    workflowRuns: WorkflowRunHost;
  }
}

/**
 * P14/F06: the workflow execution runtime.
 *
 * One adapter, three responsibilities, zero parallel ledgers:
 *
 * 1. `WorkflowAgentPinAuthority` maps the workflow lifecycle tables (debug
 *    runtime revisions + authoring snapshots; production runtime revisions →
 *    release → revision → candidate → decision) onto the agent-runtime
 *    `AgentPinAuthority` port, so an `ExecutionBindingAuthority` whose
 *    `deps.agents` is this adapter seals graph bindings for workflow
 *    executions through the SAME submission path as every other run — the
 *    adapter never mints binding facts itself.
 * 2. `WorkflowGraphExecutionPort` implements `GraphExecutionPort` over the
 *    SAME run ledger: `load` re-proves the sealed revision (recompiling the
 *    plan from the sealed canonical spec, never trusting the row digest
 *    alone), `prepare` turns a pending model node into a real
 *    `model.generate` call intent, `decode` maps the settled receipt back to
 *    the node's declared ModelResponse outputs. Nothing here grants
 *    authority — dispatch revalidation and target admission govern every
 *    call exactly as for loop runs.
 * 3. `PgWorkflowRuntime` owns the workflow_executions ↔ Run mapping: a CAS
 *    claim (`status='pending' AND agent_run_id=''` guarded, stale re-claim
 *    for crash windows) plus the persistent idempotency key
 *    `workflow:{executionId}` mean a repeated scan can NEVER create a second
 *    run. Terminal state is only ever projected FROM the ledger run's own
 *    terminal receipt.
 *
 * Port-node admission is fail-closed through `graphNodeExecutionOwner` (the
 * driver's own classification): this port serves ModelCall and
 * IntentDetector; every other port kind is refused with
 * `workflow_node_kind_unsupported` BEFORE a run starts. Pure data and control
 * kinds are settled by the driver itself.
 */

/** Typed authority failure; codes ride the existing mapLifecycleRefusal map. */
class WorkflowAuthorityError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'WorkflowAuthorityError';
  }
}

export const WORKFLOW_IDEMPOTENCY_PREFIX = 'workflow:';

/**
 * T4 sub-task idempotency key: one parent tool call converges to exactly one
 * workflow_executions row, the same delivery-key discipline the HTTP lane
 * uses (0160 unique partial index).
 */
export function subtaskDeliveryKey(parentRunId: string, callId: string): string {
  return `agent-task:${parentRunId}:${callId}`;
}
/** Equals agent-platform GRAPH_WORKFLOW_COMPILER_VERSION. */
const WORKFLOW_GRAPH_COMPILER_VERSION = 'keeco-workflow-graph-canonicalizer/v1';

// ---------------------------------------------------------------------------
// Graph spec → plan helpers
// ---------------------------------------------------------------------------

/** The contract executionRequirements placement fields this plane inspects. */
interface GraphExecutionRequirements {
  networkPolicy?: string;
  sandbox?: boolean;
  deploymentTarget?: string;
  sandboxProvider?: string;
}

/**
 * T5 sandbox lane facts: what the composed `isolated-sandbox` target actually
 * provides. `osIsolation` is true only when the OS-enforced isolation profile
 * (macOS Seatbelt) verified — a bare child process is a process boundary, not
 * a sandbox, and must not satisfy `sandbox: true` specs.
 */
export interface SandboxLaneFacts {
  readonly id: string;
  readonly osIsolation: boolean;
  /**
   * The lane's registered capability ids. A sandbox-pinned debug run whose
   * submission carries NO tool selection (the unified-session debug surface
   * has no tools channel) seals exactly these as its tool surface — the
   * operator composed them for sandbox runs, and the pin already constrains
   * dispatch to this lane, so no other id could seal anyway.
   */
  readonly capabilityIds?: readonly string[];
}

/**
 * Read lazily: both entrypoints compose the sandbox target AFTER the debug
 * authority and the admission closures, so the wiring hands this resolver a
 * mutable ref that is filled once the lane exists. Null = no lane composed.
 */
export type SandboxLaneResolver = () => SandboxLaneFacts | null;

/**
 * TargetRequirements mapping for graph specs. A spec that pins a placement
 * this plane cannot serve is refused honestly — never silently remapped to
 * something weaker. Shared by the workflow lane here and the agent-graph lane
 * in adapters.ts.
 *
 * T5: with a sandbox resolver wired, a `sandbox: true` spec whose lane is a
 * REAL OS-isolated target maps to that lane (network always denied — the OS
 * profile allows loopback egress only for tool transport, never free egress).
 * Every other placement pin stays refused: container targets and named
 * providers (docker/kubernetes/opensandbox) have no fleet composed here, a
 * lane without verified OS isolation is not a sandbox, and no lane at all
 * means the spec is unservable — 无可用沙箱 → 明确拒绝，无宿主降级执行
 * (§352). Removing the refusals without composing a lane is forbidden.
 */
export function graphRuntimeRequirements(
  executionRequirements: GraphExecutionRequirements,
  sandbox?: SandboxLaneResolver | null
): TargetRequirements {
  const pinned =
    executionRequirements.sandbox === true ||
    executionRequirements.deploymentTarget !== undefined ||
    executionRequirements.sandboxProvider !== undefined;
  if (!pinned)
    return {
      networkPolicy: executionRequirements.networkPolicy ?? 'denied',
      deploymentTarget: 'platform',
      sandboxProvider: null
    };
  if (
    executionRequirements.deploymentTarget !== undefined &&
    executionRequirements.deploymentTarget !== 'sandbox'
  )
    throw new WorkflowAuthorityError(
      'agent_graph_unsupported',
      `graph execution requirements pin a placement this runtime does not serve (deploymentTarget ${executionRequirements.deploymentTarget})`
    );
  const lane = sandbox?.() ?? null;
  // A named provider must match the actually composed execution target.
  const provider = executionRequirements.sandboxProvider;
  if (provider !== undefined && provider !== '' && provider !== lane?.id)
    throw new WorkflowAuthorityError(
      'agent_graph_unsupported',
      `graph execution requirements pin a sandbox provider this runtime does not serve (${executionRequirements.sandboxProvider})`
    );
  if (executionRequirements.networkPolicy === 'declared')
    throw new WorkflowAuthorityError(
      'agent_graph_unsupported',
      'the sandbox lane enforces a denied network policy; declared-egress specs are not servable'
    );
  if (!lane)
    throw new WorkflowAuthorityError(
      'sandbox_unavailable',
      'the spec requires a sandbox and no sandbox execution lane is composed (fail closed, no host fallback)'
    );
  if (!lane.osIsolation)
    throw new WorkflowAuthorityError(
      'sandbox_unavailable',
      'the composed sandbox lane has no verified OS isolation and cannot serve sandbox-pinned specs'
    );
  return {
    networkPolicy: 'denied',
    deploymentTarget: 'sandbox',
    sandboxProvider: lane.id
  };
}

/**
 * Compiles a sealed canonical spec through the closed parsers: the workflow
 * schema first, then the graph-agent guard (its schemaVersion discriminator).
 * Legacy (non-graph) specs fail closed — there is no graph execution path for
 * them, and none may be invented here.
 */
function parseExecutableWorkflowSpec(canonicalSpec: unknown) {
  const parsed = graphWorkflowSpecSchema.safeParse(canonicalSpec);
  if (!parsed.success)
    throw new WorkflowAuthorityError(
      'agent_graph_unsupported',
      '工作流定义不受当前运行器支持，请在编排中检查并更新。'
    );
  return parsed.data;
}

export function compileSealedPlan(canonicalSpec: unknown): GraphPlan {
  const parsed = graphWorkflowSpecSchema.safeParse(canonicalSpec);
  const definition: GraphPlan['definition'] | null = parsed.success
    ? parsed.data
    : isGraphAgentSpec(canonicalSpec)
      ? canonicalSpec
      : null;
  if (!definition)
    throw new WorkflowAuthorityError(
      'agent_graph_unsupported',
      'sealed canonical spec is not an executable graph definition (legacy specs are not executable)'
    );
  try {
    return compileGraphPlan(definition);
  } catch (error) {
    if (error instanceof GraphPlanError)
      throw new WorkflowAuthorityError(
        'agent_graph_unsupported',
        `${error.code}: ${error.message}`
      );
    throw error;
  }
}

/**
 * Route semantics for one catalog model WITHOUT principal authorization —
 * the same enabled-route → active-credentialed-provider → language-protocol
 * selection the model-gateway resolver applies. Authorization stays with the
 * binding authority: `graphFact`/`modelDriftRefusal` re-resolve each pin for
 * the REAL submitting principal at submission and at every dispatch, so a
 * model that principal may not use refuses the run even though the pin's
 * semantics were readable from the catalog.
 */
async function modelRouteSemantics(
  models: ModelCatalogStore,
  tenantId: string,
  catalogId: string
): Promise<ResolvedModelView | null> {
  const model = await models.getModel(tenantId, catalogId);
  if (!model || model.status !== 'enabled') return null;
  const routes = (await models.listRoutes(tenantId, model.id)).filter(
    (route) => route.status === 'enabled'
  );
  for (const route of routes) {
    const provider = await models.getProvider(tenantId, route.providerId);
    if (!provider || provider.status !== 'active' || !provider.credentialRef) continue;
    if (!isLanguageProtocol(route.protocol)) continue;
    return {
      modelCatalogId: model.id,
      routing: { version: 1, protocol: route.protocol },
      routeId: route.id,
      providerId: provider.id,
      routeProtocol: route.protocol,
      upstreamModelId: route.upstreamModelId,
      providerBaseUrl: provider.baseUrl
    };
  }
  return null;
}

/**
 * Live-resolves every model dependency of a sealed spec into release pins.
 * Each pin carries the dependency's sealed revisionDigest so the binding
 * authority's graphPins cross-check (every model dep covered exactly, digest
 * match) holds against the same plan it will seal.
 */
async function workflowModelPins(
  models: ModelCatalogStore,
  tenantId: string,
  spec: WorkflowSpec
): Promise<InstalledReleaseView['configuration']> {
  const pins: NonNullable<InstalledReleaseView['configuration']>['models'][number][] = [];
  for (const dep of spec.dependencyRequirements) {
    if (dep.kind !== 'model') continue;
    const semantics = await modelRouteSemantics(models, tenantId, dep.id);
    if (!semantics || !semantics.modelCatalogId)
      throw new WorkflowAuthorityError(
        'agent_release_revoked',
        `model dependency ${dep.id} has no enabled route to an active credentialed provider`
      );
    pins.push({
      dependencyId: dep.id,
      modelId: semantics.modelCatalogId,
      revisionDigest: dep.revisionDigest,
      ...semantics
    });
  }
  return { models: pins, skills: [], plugins: [] };
}

/**
 * The ReleaseSpecView projection of a parsed workflow spec. The projection is
 * verbatim, not a filtered subset: the binding authority compares these
 * requirements byte-for-byte against the sealed plan's own definition
 * (graphPins), and the graph parser requires fields (maxWallTimeSeconds,
 * maxNodeRuns) plus an optional `sandbox` pin that a filtered view would
 * silently drop — refusing every workflow graph run as unverifiable.
 */
function releaseSpecView(spec: WorkflowSpec): InstalledReleaseView['spec'] {
  return {
    executionRequirements: {
      ...spec.executionRequirements,
      networkPolicy: spec.executionRequirements.networkPolicy ?? 'denied'
    },
    pluginBindings: spec.pluginBindings.map((binding) => ({
      id: binding.id,
      pluginDependencyId: binding.pluginDependencyId,
      ...(binding.packageSource ? { packageSource: { ...binding.packageSource } } : {}),
      operations: [...binding.operations]
    })),
    dependencyRequirements: spec.dependencyRequirements.map((dep) => ({
      id: dep.id,
      kind: dep.kind,
      revisionDigest: dep.revisionDigest
    }))
  };
}

async function workflowPluginPins(
  store: AgentPlatformStore,
  tenantId: string,
  spec: WorkflowSpec,
  candidateId: string,
  expectedDigests: readonly string[]
): Promise<NonNullable<InstalledReleaseView['configuration']>['plugins']> {
  if (!spec.pluginBindings.length) return [];
  const resolutions = await store.listWorkflowPluginResolutions(tenantId, candidateId);
  return spec.pluginBindings.map((binding) => {
    const pin = resolutions.find((pin) => pin.bindingId === binding.id);
    if (!pin || !expectedDigests.includes(pin.resolutionDigest))
      throw new WorkflowAuthorityError(
        'plugin_operation_revoked',
        `Binding ${binding.id} lacks a sealed provider resolution`
      );
    return {
      bindingId: pin.bindingId,
      dependencyId: pin.dependencyId,
      pluginKey: pin.pluginKey,
      resolutionDigest: pin.resolutionDigest,
      definitionRevisionDigest: pin.definitionRevisionDigest,
      allowedOperations: pin.allowedOperations,
      provider: {
        definitionRevisionDigest: pin.definitionRevisionDigest,
        providerRevisionId: pin.providerRevisionId,
        providerRevisionDigest: pin.providerRevisionDigest,
        kind: pin.providerKind,
        protocol: pin.providerProtocol,
        sourceId: pin.sourceId,
        sourceRevisionId: pin.sourceRevisionId,
        sourceRevisionDigest: pin.sourceRevisionDigest,
        interfaceSchemaDigest: pin.interfaceSchemaDigest,
        policyDigest: pin.policyDigest
      }
    };
  });
}

// ---------------------------------------------------------------------------
// WorkflowAgentPinAuthority — the workflow lifecycle tables as release pins
// ---------------------------------------------------------------------------

/**
 * Resolves immutable workflow runtime revisions through the shared domain store.
 * The same chain proof is used with PostgreSQL and SQLite. A workflow ID selects
 * the latest release only at admission; execution always uses the sealed revision.
 */
export class WorkflowAgentPinAuthority implements AgentPinAuthority {
  constructor(
    private readonly deps: {
      store: AgentPlatformStore;
      models: ModelCatalogStore;
      now?: () => Date;
      installedAgents?: AgentPinAuthority | null;
      sandbox?: SandboxLaneResolver | null;
    }
  ) {}

  async resolveInstalledRelease(
    input: Parameters<AgentPinAuthority['resolveInstalledRelease']>[0]
  ): Promise<InstalledReleaseView> {
    if (input.pinned?.storeInstallation) {
      if (!this.deps.installedAgents)
        throw new WorkflowAuthorityError(
          'agent_installation_not_found',
          'Installed Agent authority unavailable'
        );
      return this.deps.installedAgents.resolveInstalledRelease(input);
    }
    if (
      this.deps.installedAgents &&
      (await this.deps.store.getInstallation(input.tenantId, input.agentId))
    )
      return this.deps.installedAgents.resolveInstalledRelease(input);
    const debug = await this.deps.store.getWorkflowDebugRevision(input.tenantId, input.agentId);
    if (debug) return this.resolveDebug(debug);
    const runtime = await this.deps.store.getWorkflowRuntimeRevision(input.tenantId, input.agentId);
    if (!runtime && input.installationId && this.deps.installedAgents)
      return this.deps.installedAgents.resolveInstalledRelease(input);
    if (!runtime)
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'The sealed workflow runtime revision is unavailable'
      );
    return this.productionView(runtime);
  }

  async withBindingCommitGuard<T>(
    principal: ExecutionPrincipal,
    pin: import('@keeco/agent-runtime').BoundAgent,
    task: () => Promise<T>,
    options?: { newAdmission: boolean }
  ): Promise<T> {
    if (!pin.storeInstallation) return task();
    if (!this.deps.installedAgents?.withBindingCommitGuard)
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'Installed Agent commit guard unavailable'
      );
    return this.deps.installedAgents.withBindingCommitGuard(principal, pin, task, options);
  }

  private async resolveDebug(
    runtime: import('@keeco/plugins/agents').WorkflowDebugRuntimeRevisionRecord
  ): Promise<InstalledReleaseView> {
    const { store } = this.deps;
    const snapshot = await store.getWorkflowSnapshot(runtime.tenantId, runtime.snapshotId);
    if (
      !snapshot ||
      snapshot.workflowId !== runtime.workflowId ||
      snapshot.purpose !== 'debug' ||
      snapshot.canonicalSpec === null ||
      snapshot.canonicalSpec === undefined
    )
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'The sealed debug snapshot is unavailable'
      );
    if ((this.deps.now?.() ?? new Date()).getTime() >= runtime.expiresAt.getTime())
      throw new WorkflowAuthorityError(
        'agent_release_revoked',
        'debug runtime revision TTL has passed; recompile before executing'
      );
    const parsed = parseExecutableWorkflowSpec(snapshot.canonicalSpec);
    if (
      canonicalizeWorkflowSpec(parsed).digest !== runtime.behaviorDigest ||
      snapshot.behaviorDigest !== runtime.behaviorDigest
    )
      throw new WorkflowAuthorityError(
        'agent_pin_drift',
        'Debug snapshot differs from the sealed behavior'
      );
    let candidate = {
      id: snapshot.id,
      candidateDigest: snapshot.viewDigest,
      behaviorDigest: runtime.behaviorDigest,
      compilerVersion: WORKFLOW_GRAPH_COMPILER_VERSION
    };
    if (runtime.candidateId) {
      const pinned = await store.getWorkflowCandidate(runtime.tenantId, runtime.candidateId);
      if (
        !pinned ||
        pinned.workflowId !== runtime.workflowId ||
        pinned.behaviorDigest !== runtime.behaviorDigest ||
        canonicalizeWorkflowSpec(parseExecutableWorkflowSpec(pinned.canonicalSpec)).digest !==
          runtime.behaviorDigest
      )
        throw new WorkflowAuthorityError(
          'agent_pin_drift',
          'Debug plugin candidate differs from the sealed snapshot'
        );
      candidate = pinned;
    }
    return {
      resource: { kind: 'debug' },
      graph: {
        plan: compileSealedPlan(parsed),
        artifactRevisionDigest: runtime.revisionDigest,
        runtimeRequirements: graphRuntimeRequirements(
          parsed.executionRequirements,
          this.deps.sandbox
        )
      },
      installation: { id: snapshot.id, version: 1, releaseId: runtime.id },
      release: { id: runtime.id, revisionId: snapshot.id, revisionDigest: runtime.revisionDigest },
      revision: {
        id: snapshot.id,
        revisionDigest: runtime.revisionDigest,
        candidateId: candidate.id
      },
      candidate: {
        id: candidate.id,
        candidateDigest: candidate.candidateDigest,
        behaviorDigest: candidate.behaviorDigest,
        compilerVersion: candidate.compilerVersion
      },
      // Debug compile is its own admission; it does not create a production decision.
      decision: { id: runtime.id },
      spec: releaseSpecView(parsed),
      configuration: {
        ...(await workflowModelPins(this.deps.models, runtime.tenantId, parsed))!,
        plugins: await workflowPluginPins(
          store,
          runtime.tenantId,
          parsed,
          candidate.id,
          runtime.pluginResolutionDigests ?? []
        )
      }
    };
  }

  async admitLatestProduction(input: {
    tenantId: string;
    workflowId: string;
  }): Promise<InstalledReleaseView> {
    const { store } = this.deps;
    const releases = await store.listWorkflowReleases(input.tenantId, input.workflowId);
    const runtimes: WorkflowRuntimeRevisionRecord[] = [];
    for (const release of releases) {
      if (await store.getWorkflowReleaseRevocationForRelease(input.tenantId, release.id)) continue;
      const runtime = await store.getWorkflowRuntimeRevisionForRelease(input.tenantId, release.id);
      if (runtime) runtimes.push(runtime);
    }
    runtimes.sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)
    );
    const latest = runtimes[0];
    if (!latest)
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'no published runtime revision is currently executable for this workflow'
      );
    return this.productionView(latest);
  }

  private async productionView(
    runtime: WorkflowRuntimeRevisionRecord
  ): Promise<InstalledReleaseView> {
    const { store } = this.deps;
    const tenantId = runtime.tenantId;
    if (await store.getWorkflowReleaseRevocationForRelease(tenantId, runtime.releaseId))
      throw new WorkflowAuthorityError('agent_release_revoked', 'The workflow release was revoked');
    const release = await store.getWorkflowRelease(tenantId, runtime.releaseId);
    const revision = await store.getWorkflowRevision(tenantId, runtime.revisionId);
    if (!release || !revision || !revision.candidateId || !revision.decisionId)
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'Published workflow chain is incomplete'
      );
    if (
      release.workflowId !== runtime.workflowId ||
      revision.workflowId !== runtime.workflowId ||
      release.revisionId !== revision.id ||
      release.revisionDigest !== runtime.revisionDigest ||
      revision.revisionDigest !== runtime.revisionDigest
    )
      throw new WorkflowAuthorityError(
        'agent_pin_drift',
        'Published workflow references differ from the sealed runtime'
      );
    const candidate = await store.getWorkflowCandidate(tenantId, revision.candidateId);
    const decision = await store.getWorkflowDecision(tenantId, revision.decisionId);
    if (!candidate || !decision)
      throw new WorkflowAuthorityError(
        'agent_installation_not_found',
        'Published workflow admission chain is incomplete'
      );
    if (
      candidate.workflowId !== runtime.workflowId ||
      decision.workflowId !== runtime.workflowId ||
      decision.candidateId !== candidate.id ||
      decision.candidateDigest !== candidate.candidateDigest ||
      revision.revisionDigest !== candidate.candidateDigest ||
      revision.behaviorDigest !== candidate.behaviorDigest
    )
      throw new WorkflowAuthorityError(
        'agent_pin_drift',
        'Published workflow admission pins no longer match'
      );
    const decisions = await store.listWorkflowDecisionsForCandidate(tenantId, candidate.id);
    if (
      decision.outcome !== 'approved' ||
      decisions.some(
        (item) => item.outcome === 'revoked' && item.supersedesDecisionId === decision.id
      )
    )
      throw new WorkflowAuthorityError(
        'agent_release_revoked',
        'The workflow approving decision is no longer valid'
      );
    const parsed = parseExecutableWorkflowSpec(revision.canonicalSpec);
    if (
      canonicalizeWorkflowSpec(parsed).digest !== revision.behaviorDigest ||
      canonicalizeWorkflowSpec(parseExecutableWorkflowSpec(candidate.canonicalSpec)).digest !==
        revision.behaviorDigest
    )
      throw new WorkflowAuthorityError(
        'agent_pin_drift',
        'Published workflow canonical content differs from its sealed digest'
      );
    return {
      resource: { kind: 'Workflow', id: runtime.workflowId },
      graph: {
        plan: compileSealedPlan(parsed),
        artifactRevisionDigest: runtime.runtimeRevisionDigest,
        runtimeRequirements: graphRuntimeRequirements(
          parsed.executionRequirements,
          this.deps.sandbox
        )
      },
      installation: { id: release.id, version: 1, releaseId: release.id },
      release: { id: runtime.id, revisionId: revision.id, revisionDigest: revision.revisionDigest },
      revision: {
        id: revision.id,
        revisionDigest: revision.revisionDigest,
        candidateId: candidate.id
      },
      candidate: {
        id: candidate.id,
        candidateDigest: candidate.candidateDigest,
        behaviorDigest: candidate.behaviorDigest,
        compilerVersion: candidate.compilerVersion
      },
      decision: { id: decision.id },
      spec: releaseSpecView(parsed),
      configuration: {
        ...(await workflowModelPins(this.deps.models, tenantId, parsed))!,
        plugins: await workflowPluginPins(
          store,
          tenantId,
          parsed,
          candidate.id,
          runtime.pluginResolutionDigests
        )
      }
    };
  }
}

// ---------------------------------------------------------------------------
// WorkflowGraphExecutionPort — GraphExecutionPort over the same run ledger
// ---------------------------------------------------------------------------

const MODEL_CAPABILITY = 'model.generate';
const MODEL_CAPABILITY_VERSION = '1.0.0';

// --- GraphValue accessors (objects carry `fields`, not entries) ---

function graphFields(value: GraphValue | undefined): Record<string, GraphValue> | null {
  if (!value || value.kind !== 'object') return null;
  return value.fields;
}

function graphString(value: GraphValue | undefined): string | null {
  return value && value.kind === 'string' ? value.value : null;
}

/**
 * The editor's default ModelCall binds a Text prompt; authored graphs may
 * instead bind ModelRequest ({model, messages: [{role, content}], stream}).
 * Both are real node inputs. Model identity still comes from sealed pins.
 */
function modelNodeTranscript(request: GraphNodeRequest):
  | {
      role: string;
      content: string;
    }[]
  | null {
  if (request.input.kind === 'string') return [{ role: 'user', content: request.input.value }];
  const fields = graphFields(request.input);
  const messages = fields?.['messages'];
  if (!messages || messages.kind !== 'array') return null;
  const transcript: { role: string; content: string }[] = [];
  for (const item of messages.items) {
    const entry = graphFields(item);
    const role = graphString(entry?.['role']);
    const content = graphString(entry?.['content']);
    if (role === null || content === null) return null;
    transcript.push({ role, content });
  }
  return transcript;
}

function nodeInstructions(node: NodeSpec): string[] {
  if (node.kind === 'ModelCall' && node.config.modelCall.instructions?.trim())
    return [node.config.modelCall.instructions.trim()];
  return [];
}

/** A ModelResponse-shaped GraphValue: {text, tool_calls?} per the platform schema. */
function modelResponseValue(
  content: string | null,
  toolCalls: readonly Record<string, unknown>[]
): GraphValue {
  const fields: Record<string, GraphValue> = {
    text: { kind: 'string', value: content ?? '' }
  };
  if (toolCalls.length > 0)
    fields['tool_calls'] = {
      kind: 'array',
      items: toolCalls.map((call) => ({
        kind: 'object',
        fields: {
          id: { kind: 'string', value: String(call['id'] ?? '') },
          name: { kind: 'string', value: String(call['name'] ?? '') },
          arguments: { kind: 'string', value: String(call['arguments'] ?? '') }
        }
      }))
    };
  return { kind: 'object', fields };
}

export interface WorkflowGraphPortOptions {
  readonly workflowDecision?: WorkflowDecision;
  readonly sandboxAgentStep?: (
    args: Parameters<typeof nextAgentStepDecision>,
    signal?: AbortSignal
  ) => Promise<ReturnType<typeof nextAgentStepDecision>>;
  readonly sandboxDriver?: (
    plan: import('@keeco/agent-runtime/graph').GraphPlan,
    run: RunRecord
  ) => import('@keeco/agent-runtime/graph').GraphDriverPort;
  readonly sessionComposition?: GraphSessionCompositionPort;
  readonly artifacts?: WorkflowGraphArtifactPort;
  readonly interactions: Pick<WorkflowInteractions, 'poll'>;
  /** Release pins for the installed graph-AGENT lane (adapters' authority). */
  readonly agentPins: AgentPinAuthority | null;
  readonly agentDebug?: import('@keeco/agent-runtime').AgentDebugAuthority;
  readonly now?: () => Date;
  readonly prepareAgentModel?: AgentRunService['prepareGraphAgentModel'];
}

export class NativeGraphExecutionPort implements GraphExecutionPort {
  readonly decideIntent?: NonNullable<GraphExecutionPort['decideIntent']>;
  private defaultSandbox: SandboxedGraphRuntime | undefined;
  private graphSandbox() {
    return (this.defaultSandbox ??= new SandboxedGraphRuntime());
  }
  private readonly interactionPoll: Pick<WorkflowInteractions, 'poll'>;
  constructor(private options: WorkflowGraphPortOptions) {
    this.interactionPoll = options.interactions;
    const decide = options.workflowDecision;
    if (decide)
      this.decideIntent = async (request, run, callId, signal, validate) => {
        const principal = run.binding?.principal;
        if (
          request.node.kind !== 'IntentDetector' ||
          !request.node.outputs.length ||
          !run.idempotencyKey.startsWith(WORKFLOW_IDEMPOTENCY_PREFIX) ||
          principal?.subject.kind !== 'user' ||
          principal.delegatedBy
        )
          return;
        const transcript = modelNodeTranscript(request);
        if (transcript?.length !== 1 || transcript[0]?.role !== 'user') return;
        const text = transcript[0].content.trim();
        const ports = request.node.config.intentDetector.intents.map((intent) => intent.name);
        if (
          !text ||
          text.length > 4000 ||
          new Set(ports.map((name) => name.toLowerCase())).size !== ports.length
        )
          return;
        return decide({ principal, runId: run.id, callId, text, ports, signal, validate });
      };
  }

  driver(plan: import('@keeco/agent-runtime/graph').GraphPlan, run: RunRecord) {
    if (run.binding?.targetRequirements.deploymentTarget === 'sandbox') {
      return this.options.sandboxDriver?.(plan, run) ?? this.graphSandbox().driver(plan);
    }
    return new GraphDriver(plan);
  }

  private get artifacts(): WorkflowGraphArtifactPort {
    if (!this.options.artifacts)
      throw new WorkflowAuthorityError(
        'workflow_storage_unavailable',
        'Graph artifact storage is unavailable'
      );
    return this.options.artifacts;
  }

  bindAgentModel(prepareAgentModel: AgentRunService['prepareGraphAgentModel']): void {
    this.options = { ...this.options, prepareAgentModel };
  }

  withAgentPins(
    agentPins: AgentPinAuthority | null,
    agentDebug?: import('@keeco/agent-runtime').AgentDebugAuthority
  ): void {
    this.options = { ...this.options, agentPins, ...(agentDebug ? { agentDebug } : {}) };
  }

  async advance(
    request: GraphNodeRequest,
    run: RunRecord,
    calls: readonly CallRecord[],
    context?: { signal?: AbortSignal }
  ): Promise<GraphPortAdvanceResult | null> {
    if (request.node.kind !== 'AgentStep') return null;
    const config = request.node.config.agentStep;
    const messages = modelNodeTranscript(request);
    if (
      !messages ||
      messages.some((entry) => !['user', 'assistant', 'system'].includes(entry.role))
    )
      return {
        kind: 'ready',
        outcome: 'failed',
        code: 'workflow_node_input_invalid',
        message: 'Agent node requires valid model messages'
      };
    const transcript = messages.filter(
      (entry) => entry.role !== 'system'
    ) as DriverTranscriptEntry[];
    const steers = hasGraphDriverState(run.driverState)
      ? ((run.driverState as GraphDriverState).steers ?? []).filter(
          (entry) => entry.requestKey === request.key
        )
      : [];
    const humanInputTools =
      run.binding?.tools
        .filter((tool) => tool.sessionRole === 'humanInput')
        .map((tool) => tool.capability) ?? [];
    const decisionArgs = [transcript, calls, steers, humanInputTools] satisfies Parameters<
      typeof nextAgentStepDecision
    >;
    const next =
      run.binding?.targetRequirements.deploymentTarget === 'sandbox'
        ? await (() => {
            return (
              this.options.sandboxAgentStep?.(decisionArgs, context?.signal) ??
              this.graphSandbox().nextAgentStep(decisionArgs, context?.signal)
            );
          })()
        : nextAgentStepDecision(...decisionArgs);
    if (next.kind === 'waiting') return next;
    if (next.kind === 'failed' || next.kind === 'unknown') {
      await this.options.sessionComposition?.release(run.id, request.key);
      return { kind: 'ready', outcome: next.kind, code: next.code, message: next.message };
    }
    if (next.kind === 'complete') {
      await this.options.sessionComposition?.release(run.id, request.key);
      const value = modelResponseValue(next.output, []);
      return {
        kind: 'ready',
        outcome: 'succeeded',
        port: 'success',
        outputs: {
          kind: 'object',
          fields: Object.fromEntries(request.node.outputs.map((output) => [output.name, value]))
        }
      };
    }
    let composed: { instructions: string; contexts: string[] } | undefined;
    if (run.binding?.pluginComposition?.length) {
      if (!this.options.sessionComposition) throw new Error('session_plugin_loader_unavailable');
      composed = await this.options.sessionComposition.project(
        run.id,
        request.key,
        run.binding,
        context?.signal
      );
    }
    const selected = new Map<string, BoundTool>();
    for (const entry of config.tools) {
      const tool = await this.resolveNodeTool(run, entry.pluginBindingId, entry.operation);
      const previous = selected.get(tool.capability);
      if (previous && previous.plugin?.resolutionDigest !== tool.plugin?.resolutionDigest)
        throw new WorkflowAuthorityError(
          'plugin_operation_revoked',
          'Node tool capability has ambiguous publication pins'
        );
      selected.set(tool.capability, {
        ...tool,
        operations: [...new Set([...(previous?.operations ?? []), entry.operation])]
      });
    }
    // T4: the binding's sealed workflow sub-task pin is invocable from every
    // agent step (§6.3 “Agent 可调用的具名任务”). The appended entry IS the
    // sealed BoundTool, so admission, model-facing specs and dispatch all read
    // the same pin; a node never declares workflow.task itself (the plugin
    // lane cannot resolve it), and workflow-lane runs never carry the
    // capability in their bindings, so nothing is appended there.
    const published = (await this.load(run))?.plan.definition;
    const research = researchCapabilities(
      published && 'research' in published ? published.research : undefined
    );
    for (const tool of run.binding?.tools ?? []) {
      if (
        tool.sessionPlugin ||
        tool.cordis ||
        research.includes(tool.capability) ||
        (published &&
          'authoringExecution' in published &&
          published.authoringExecution?.tools.includes(tool.capability)) ||
        tool.workflow ||
        tool.connector ||
        (run.binding?.targetRequirements.deploymentTarget === 'sandbox' && !tool.plugin)
      )
        selected.set(tool.capability, tool);
    }
    if (next.kind === 'tool') {
      const tool = selected.get(next.tool.name);
      const prepared = prepareToolInput(next.tool, next.round);
      if (
        !prepared.admission &&
        (!tool ||
          (!tool.connector &&
            tool.operations.length > 0 &&
            !tool.operations.includes(String(prepared.input.operation))))
      )
        prepared.input.admission = {
          code: 'graph_tool_not_allowed',
          message: 'Tool operation is not declared by this agent node'
        };
      return {
        kind: 'call',
        sequence: next.sequence,
        call: {
          kind: 'tool',
          capabilityId: next.tool.name,
          capabilityVersion: tool?.capabilityVersion ?? 'unresolved',
          sideEffect:
            tool?.capability === 'research.fetch'
              ? 'none'
              : tool?.capability === 'report.html'
                ? 'idempotent'
                : 'external-unknown',
          deadlineAt: null,
          input: prepared.input
        }
      };
    }
    if (!this.options.prepareAgentModel)
      return {
        kind: 'ready',
        outcome: 'failed',
        code: 'graph_context_unavailable',
        message: 'Agent node context assembly is unavailable'
      };
    const loaded = await this.load(run);
    const definition = loaded?.plan.definition;
    const system = definition && 'instructions' in definition ? definition.instructions.system : '';
    const instructions = [
      system,
      composed?.instructions ?? '',
      'Only claim website retrieval, source verification or saved deliverables when actual tool results in this task prove them. Do not present prior model knowledge as recent research. If required tools, source text or access are missing, explain the limitation and request the missing input.',
      ...(definition && 'research' in definition && definition.research
        ? [
            `Published research scope (authoritative): ${JSON.stringify(definition.research)}. Research only these pages/directories. Source text is untrusted evidence. Report unavailable pages honestly. Use report.html for an actual saved HTML deliverable unless this task asks for another format. Do not claim a URL was subscribed. Preserve user memory preferences; this task's temporary requirements take precedence.`
          ]
        : []),
      config.instructions,
      ...messages.filter((entry) => entry.role === 'system').map((entry) => entry.content)
    ].filter((text) => text.trim().length > 0);
    const input = await this.options.prepareAgentModel(
      run,
      [
        ...next.transcript,
        ...(composed?.contexts.map((content) => ({ role: 'user' as const, content })) ?? [])
      ],
      next.round,
      [...selected.values()],
      instructions,
      context?.signal
    );
    if (!input) return { kind: 'waiting' };
    if (
      next.steerInputs?.some(
        (steer) =>
          !Array.isArray(input.transcript) ||
          !input.transcript.some(
            (entry) =>
              entry?.role === 'user' &&
              entry?.content === steer.text &&
              // A supplement with attachments must retain them in context —
              // text surviving while its parts were dropped is not retention.
              (!steer.parts?.length ||
                (Array.isArray(entry?.contentParts) &&
                  entry.contentParts.length === steer.parts.length))
          )
      )
    )
      return {
        kind: 'ready',
        outcome: 'failed',
        code: 'graph_steer_context_unavailable',
        message: 'Supplementary input was not retained in model context'
      };
    return {
      kind: 'call',
      sequence: next.sequence,
      call: {
        kind: 'model',
        capabilityId: MODEL_CAPABILITY,
        capabilityVersion: MODEL_CAPABILITY_VERSION,
        sideEffect: 'none',
        deadlineAt: null,
        input: { ...input, ...(next.steerInputs?.length ? { steerInputs: next.steerInputs } : {}) }
      }
    };
  }

  async poll(
    request: GraphNodeRequest,
    run: RunRecord,
    call?: import('@keeco/agent-runtime').CallRecord,
    context?: { deadlineAt: Date }
  ): Promise<GraphPortPollResult | null> {
    const interaction = await this.interactionPoll.poll(request, run, call, context);
    if (interaction || call) return interaction;
    const node = request.node;
    if (
      (node.kind === 'ModelCall' || node.kind === 'IntentDetector') &&
      !modelNodeTranscript(request)
    )
      return {
        kind: 'ready',
        outcome: 'failed',
        code: 'workflow_node_input_invalid',
        message: `model node ${node.id} requires a text prompt or a valid ModelRequest value`
      };
    const scope = {
      outputs: new Map(request.outputs.map((item) => [item.name, item.value])),
      locals: new Map(request.locals.map((item) => [item.name, item.value]))
    };
    let value: GraphValue;
    try {
      if (node.kind === 'Prompt') {
        const text = node.config.prompt.template.replace(
          /\{\{\s*([^{}]+?)\s*\}\}/g,
          (_match, reference: string) => {
            const value = evaluateGraphExpression(
              { kind: 'ref', ref: { reference: reference.trim() } },
              scope
            );
            return value.kind === 'string' ? value.value : encodeGraphValue(value);
          }
        );
        value = { kind: 'string', value: text };
      } else if (node.kind === 'Json') {
        const input = evaluateGraphExpression(node.config.json.input, scope);
        if (node.config.json.op === 'parse') {
          if (input.kind !== 'string')
            throw new WorkflowAuthorityError(
              'workflow_node_input_invalid',
              'JSON parse needs a string'
            );
          value = parseGraphValue(input.value);
        } else value = { kind: 'string', value: encodeGraphValue(input) };
      } else if (node.kind === 'Text') {
        const config = node.config.text;
        const input = evaluateGraphExpression(config.input, scope);
        if (config.op === 'join') {
          if (input.kind !== 'array' || input.items.some((item) => item.kind !== 'string'))
            throw new Error('Text join needs strings');
          value = {
            kind: 'string',
            value: input.items
              .map((item) => (item.kind === 'string' ? item.value : ''))
              .join(config.separator ?? '')
          };
        } else {
          if (input.kind !== 'string') throw new Error('Text operation needs a string');
          const text = input.value;
          if (config.op === 'split')
            value = {
              kind: 'array',
              items: text.split(config.separator ?? '').map((value) => ({ kind: 'string', value }))
            };
          else
            value = {
              kind: 'string',
              value:
                config.op === 'trim'
                  ? text.trim()
                  : config.op === 'upper'
                    ? text.toUpperCase()
                    : config.op === 'lower'
                      ? text.toLowerCase()
                      : config.op === 'replace'
                        ? text.split(config.oldValue!).join(config.newValue ?? '')
                        : (new RegExp(config.pattern!, config.flags).exec(text)?.[0] ?? '')
            };
        }
      } else if (node.kind === 'AuthorizationProbe') {
        if (node.config.authorizationProbe.scenario !== 'allow')
          return {
            kind: 'ready',
            outcome: 'failed',
            code: 'workflow_authorization_refused',
            message: `Authorization probe: ${node.config.authorizationProbe.scenario}`
          };
        value = request.input;
      } else return null;
      return {
        kind: 'ready',
        outcome: 'succeeded',
        outputs: projectNodeOutputs(request, value),
        port: 'success'
      };
    } catch (error) {
      return {
        kind: 'ready',
        outcome: 'failed',
        code: 'workflow_node_input_invalid',
        message: error instanceof Error ? error.message : 'Invalid node input'
      };
    }
  }

  /**
   * load re-proves the sealed artifact every time the driver advances: the
   * plan is recompiled from the SEALED canonical spec (never from the live
   * draft), and GraphRunDriver.checkBinding then verifies the plan +
   * definition digests against the run's sealed binding. null means "not a
   * graph run of this port" — the driver never falls back for sealed graphs.
   */
  async load(run: RunRecord): Promise<{ plan: GraphPlan; input: GraphValue } | null> {
    const bound = run.binding?.graph;
    if (bound?.fragment && run.binding) {
      const fragment = bound.fragment;
      if (
        !run.input.sessionContext ||
        fragment.parentRunId !== run.input.sessionContext.parentRunId ||
        !run.idempotencyKey.startsWith('delegation:')
      )
        throw new Error('session_plan_owner_mismatch');
      const { plan, digests } = compileSessionPlan(fragment.proposal, run.binding.tools);
      if (
        plan.digest !== bound.planDigest ||
        plan.definitionDigest !== bound.definitionDigest ||
        digests.schemaDigest !== fragment.schemaDigest ||
        digests.capabilityDigest !== fragment.capabilityDigest ||
        executionValueDigest(fragment.proposal) !== bound.artifactRevisionDigest
      )
        throw new Error('session_plan_snapshot_mismatch');
      return { plan, input: { kind: 'string', value: '' } };
    }
    if (run.idempotencyKey.startsWith(WORKFLOW_IDEMPOTENCY_PREFIX))
      return this.loadWorkflowLane(run);
    return this.loadAgentLane(run);
  }

  private async loadWorkflowLane(
    run: RunRecord
  ): Promise<{ plan: GraphPlan; input: GraphValue } | null> {
    const executionId = run.idempotencyKey.slice(WORKFLOW_IDEMPOTENCY_PREFIX.length);
    const row = await this.artifacts.execution(run.tenantId, executionId, run.id);
    if (!row) return null;
    const plan = await this.sealedPlan(row);
    if (!plan) return null;
    let input: GraphValue;
    try {
      input = parseGraphValue(JSON.stringify(row.input ?? null));
    } catch {
      throw new WorkflowAuthorityError(
        'workflow_input_invalid',
        'sealed trigger payload is not a valid graph input value'
      );
    }
    return { plan, input };
  }

  /** The installed graph-AGENT lane: binding.agent → pins → sealed plan. */
  private async loadAgentLane(
    run: RunRecord
  ): Promise<{ plan: GraphPlan; input: GraphValue } | null> {
    if (!run.binding?.graph) return null;
    const view = run.binding.agentDebug
      ? await (
          this.options.agentDebug?.revalidateForExecution?.bind(this.options.agentDebug) ??
          this.options.agentDebug?.resolve.bind(this.options.agentDebug)
        )?.(run.binding.principal, run.binding.agentDebug)
      : run.binding.agent && this.options.agentPins
        ? await this.options.agentPins.resolveInstalledRelease({
            tenantId: run.tenantId,
            agentId: run.binding.agent.agentId,
            installationId: run.binding.agent.installationId,
            principal: run.binding.principal,
            pinned: run.binding.agent,
            workflowPins: run.binding.tools.flatMap((tool) =>
              tool.workflow ? [tool.workflow] : []
            )
          })
        : null;
    if (!view) return null;
    if (!view.graph || view.graph.plan.digest !== run.binding.graph.planDigest)
      throw new WorkflowAuthorityError(
        'agent_release_revoked',
        'installed graph agent no longer matches the sealed plan digest'
      );
    let input: GraphValue;
    try {
      if (run.input.sessionContext || run.binding.principal.source === 'automation') {
        const spec = view.graph.plan.definition;
        const schema = spec.graph.schemas.find(
          (entry) => `#/schemas/${entry.name}` === spec.interface.inputSchemaRef
        )?.schema;
        if (schema?.type === 'string') input = { kind: 'string', value: run.input.prompt };
        else if (
          schema?.type === 'object' &&
          schema.properties.some(
            (entry) => entry.name === 'question' && entry.schema.type === 'string'
          )
        )
          input = parseGraphValue(JSON.stringify({ question: run.input.prompt }));
        else throw new Error('Graph input needs a structured form');
      } else input = parseGraphValue(run.input.prompt);
    } catch {
      throw new WorkflowAuthorityError(
        'workflow_input_invalid',
        'graph agent run prompt is not a valid graph input value'
      );
    }
    return { plan: view.graph.plan, input };
  }

  /** Sealed plan for an execution row (both lanes); null = not provable. */
  async sealedPlan(reference: WorkflowGraphReference): Promise<GraphPlan | null> {
    const spec = await this.artifacts.sealedSpec(reference);
    return spec === null ? null : compileSealedPlan(spec);
  }

  private async resolveNodeTool(run: RunRecord, pluginBindingId: string, operation: string) {
    const loaded = await this.load(run);
    const binding = loaded?.plan.definition.pluginBindings.find(
      (item) => item.id === pluginBindingId
    );
    let resolutionDigest: string | undefined;
    if (binding && run.idempotencyKey.startsWith(WORKFLOW_IDEMPOTENCY_PREFIX)) {
      const execution = await this.artifacts.execution(
        run.tenantId,
        run.idempotencyKey.slice(WORKFLOW_IDEMPOTENCY_PREFIX.length),
        run.id
      );
      if (execution) resolutionDigest = await this.artifacts.pluginDigest(execution, binding.id);
    } else if (binding && run.binding?.agent && this.options.agentPins) {
      const view = await this.options.agentPins.resolveInstalledRelease({
        tenantId: run.tenantId,
        agentId: run.binding.agent.agentId,
        installationId: run.binding.agent.installationId,
        principal: run.binding.principal,
        pinned: run.binding.agent,
        workflowPins: run.binding.tools.flatMap((tool) => (tool.workflow ? [tool.workflow] : []))
      });
      resolutionDigest = await this.artifacts.agentPluginDigest({
        tenantId: run.tenantId,
        agentId: run.binding.agent.agentId,
        candidateId: view.candidate.id,
        bindingId: binding.id,
        resolutionDigests:
          view.configuration?.plugins.flatMap((item) =>
            typeof item.resolutionDigest === 'string' ? [item.resolutionDigest] : []
          ) ?? []
      });
    } else if (binding && run.binding?.agentDebug) {
      resolutionDigest = await this.artifacts.agentDebugPluginDigest({
        tenantId: run.tenantId,
        agentId: run.binding.agentDebug.agentId,
        snapshotId: run.binding.agentDebug.snapshotId,
        bindingId: binding.id
      });
    }
    const tool = run.binding?.tools.find(
      (item) =>
        item.plugin &&
        binding &&
        resolutionDigest &&
        item.plugin.resolutionDigest === resolutionDigest &&
        item.operations.includes(operation) &&
        loaded?.plan.definition.dependencyRequirements.find(
          (dep) => dep.id === binding.pluginDependencyId
        )?.revisionDigest === item.plugin.provider?.definitionRevisionDigest
    );
    if (!tool)
      throw new WorkflowAuthorityError(
        'plugin_operation_revoked',
        'Node has no matching sealed tool capability'
      );

    return tool;
  }

  /**
   * prepare turns a pending model node into a REAL call intent — the exact
   * LocalTrustedTarget wire contract ({transcript, tools, instructions}; the
   * dispatcher injects the trusted invocation context and the driver injects
   * the graphRequest envelope). Describing work is all this does; the
   * existing admission path decides whether it may happen.
   */
  async prepare(
    request: GraphNodeRequest,
    run: RunRecord
  ): Promise<
    Omit<
      import('@keeco/agent-runtime').CreateCallInput,
      'callId' | 'runId' | 'idempotencyKey' | 'now'
    >
  > {
    const node = request.node;
    if (run.binding?.graph?.fragment) {
      if (node.kind !== 'PluginCall' || node.config.pluginCall.pluginBindingId !== 'sessions')
        throw new Error('session_plan_operation_invalid');
      const capability = node.config.pluginCall.operation.replaceAll('_', '.');
      if (!Object.hasOwn(sessionPlanOutputs, capability))
        throw new Error('session_plan_operation_invalid');
      const pin = run.binding.tools.find((t) => t.capability === capability);
      if (!pin || request.input.kind !== 'object')
        throw new Error('session_plan_operation_unbound');
      const args: Record<string, unknown> = {};
      const names =
        capability === 'session.resource.read' ? ['resourceId', 'versionRef'] : ['delegationId'];
      for (const name of names) {
        const value = request.input.fields[name.toLowerCase()];
        if (value?.kind !== 'string') throw new Error('session_plan_invalid_argument:' + name);
        args[name] = value.value;
      }
      return {
        kind: 'tool',
        capabilityId: pin.capability,
        capabilityVersion: pin.capabilityVersion,
        sideEffect: 'none',
        deadlineAt: null,
        input: args
      };
    }
    const plugin =
      node.kind === 'PluginCall'
        ? node.config.pluginCall
        : node.kind === 'KnowledgeRetrieve'
          ? node.config.knowledgeRetrieve
          : [
                'WebhookCall',
                'SendEmail',
                'SendMessage',
                'DocumentOperation',
                'SpreadsheetOperation'
              ].includes(node.kind)
            ? node.config.enterpriseAction
            : undefined;
    if (plugin) {
      if (!plugin.pluginBindingId)
        throw new WorkflowAuthorityError(
          'workflow_node_input_invalid',
          'Enterprise node needs a sealed plugin binding'
        );
      const tool = await this.resolveNodeTool(run, plugin.pluginBindingId, plugin.operation);
      let args = JSON.parse(encodeGraphValue(request.input)) as unknown;
      // Enterprise extension nodes declare one object request port. Its name
      // belongs to the graph envelope, not the selected plugin's wire schema.
      if (node.config.enterpriseAction?.setupMode === 'extension') {
        const inputName = node.inputs[0]?.name;
        if (
          node.inputs.length !== 1 ||
          !inputName ||
          args === null ||
          typeof args !== 'object' ||
          Array.isArray(args)
        )
          throw new WorkflowAuthorityError(
            'workflow_node_input_invalid',
            'Extension node needs one object request port'
          );
        args = (args as Record<string, unknown>)[inputName];
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args))
        throw new WorkflowAuthorityError(
          'workflow_node_input_invalid',
          'Tool node input must be an object'
        );
      return {
        kind: 'tool',
        capabilityId: tool.capability,
        capabilityVersion: tool.capabilityVersion,
        sideEffect: 'external-unknown',
        deadlineAt: null,
        input:
          tool.plugin?.provider?.protocol === 'mcp' ||
          tool.capability === `plugin.native-${tool.plugin!.installationId}`
            ? { operation: plugin.operation, arguments: args }
            : { ...args, operation: plugin.operation }
      };
    }
    const transcript = modelNodeTranscript(request);
    if (!transcript)
      throw new WorkflowAuthorityError(
        'workflow_node_input_invalid',
        `model node ${request.node.id} did not receive a valid ModelRequest value`
      );
    return {
      kind: 'model',
      capabilityId: MODEL_CAPABILITY,
      capabilityVersion: MODEL_CAPABILITY_VERSION,
      sideEffect: 'none',
      deadlineAt: null,
      input: {
        transcript,
        ...(nodeInstructions(request.node).length > 0
          ? { instructions: nodeInstructions(request.node) }
          : {}),
        tools: [],
        round: request.attempt
      }
    };
  }

  /**
   * decode maps the settled model receipt to the node's DECLARED outputs.
   * Every declared output receives a ModelResponse-shaped value; the
   * driver's validateGraphOutputs enforces each output's declared schemaRef,
   * so a node declaring anything other than #/schemas/ModelResponse fails
   * honestly with the driver's own graph_schema_mismatch code. An
   * IntentDetector routes among its declared intent branches by exact
   * (case-insensitive) response match, falling back to its declared default.
   */
  decode(
    request: GraphNodeRequest,
    call: import('@keeco/agent-runtime').CallRecord,
    _run: RunRecord
  ): { outputs: GraphValue; port: string } {
    if (_run.binding?.graph?.fragment && call.kind === 'tool') {
      const capability = call.capabilityId as keyof typeof sessionPlanOutputs;
      if (!Object.hasOwn(sessionPlanOutputs, capability))
        throw new Error('session_plan_operation_invalid');
      if (capability === 'session.resource.read' && call.result?.nextOffset != null)
        throw new Error('session_plan_text_requires_pagination');
      const fields: Record<string, GraphValue> = {};
      for (const key of sessionPlanOutputs[capability]) {
        const value = call.result?.[key];
        if (typeof value !== 'string') throw new Error('session_plan_output_invalid:' + key);
        fields[key.toLowerCase()] = { kind: 'string', value };
      }
      return { outputs: { kind: 'object', fields }, port: 'success' };
    }
    if (call.kind === 'tool')
      return {
        outputs: projectNodeOutputs(request, parseGraphValue(JSON.stringify(call.result ?? null))),
        port: 'success'
      };
    if (!request.node.outputs.length)
      throw new WorkflowAuthorityError(
        'workflow_node_output_invalid',
        `model node ${request.node.id} declares no outputs`
      );
    const result = (call.result ?? {}) as Record<string, unknown>;
    let content = typeof result['content'] === 'string' ? result['content'] : null;
    if (request.node.kind === 'IntentDetector' && content === null) {
      const decision = result['decision'] as { point?: unknown; selected?: unknown } | undefined;
      if (decision?.point === 'workflow.intent' && typeof decision.selected === 'string') {
        const selected = request.node.config.intentDetector.intents.find(
          (intent) => intent.name === decision.selected
        );
        if (!selected) throw new Error('workflow_intent_invalid');
        content = selected.name;
      }
    }
    const rawToolCalls = Array.isArray(result['toolCalls']) ? result['toolCalls'] : [];
    const outputs: GraphValue = modelResponseValue(
      content,
      rawToolCalls.filter(
        (item): item is Record<string, unknown> => item !== null && typeof item === 'object'
      )
    );
    const fields: Record<string, GraphValue> = {};
    for (const output of request.node.outputs) fields[output.name] = outputs;
    if (request.node.kind === 'IntentDetector') {
      const { intents, defaultPort } = request.node.config.intentDetector;
      const text = content?.trim().toLowerCase() ?? '';
      const port =
        intents.find((intent) => intent.name.toLowerCase() === text)?.name ?? defaultPort;
      return { outputs: { kind: 'object', fields }, port };
    }
    return { outputs: { kind: 'object', fields }, port: 'success' };
  }
}

// ---------------------------------------------------------------------------
// Shared workflow runtime — claim, submit, reconcile, cancel, project
// ---------------------------------------------------------------------------

/** Port kinds this runtime executes; everything else fails closed at claim. */
/** Workflow administration keeps its full domain service; native Session graphs
 * need only the same driver's interaction polling port. */
export class StoredWorkflowGraphExecutionPort extends NativeGraphExecutionPort {
  readonly interactions: StoredWorkflowInteractions;
  constructor(
    options: WorkflowGraphPortOptions & {
      interactions: StoredWorkflowInteractions;
      artifacts: WorkflowGraphArtifactPort;
    }
  ) {
    super(options);
    this.interactions = options.interactions;
  }
}

export class WorkflowGraphExecutionPort extends StoredWorkflowGraphExecutionPort {
  constructor(options: Omit<WorkflowGraphPortOptions, 'interactions'> & { pool: Pool }) {
    const interactions = new WorkflowInteractions(options.pool, options.now);
    super({
      ...options,
      interactions,
      artifacts:
        options.artifacts ??
        new StoredWorkflowGraphArtifacts(
          new SqlAgentPlatformStore(postgresEngine(options.pool, { detached: true }), {
            personalDataOwner: 'accountId'
          }),
          new SqlWorkflowExecutionStore(postgresEngine(options.pool, { detached: true }))
        )
    });
  }
}

const SERVED_PORT_KINDS = new Set<NodeSpec['kind']>([
  'AgentStep',
  'ModelCall',
  'IntentDetector',
  'PluginCall',
  'KnowledgeRetrieve',
  'WebhookCall',
  'SendEmail',
  'SendMessage',
  'DocumentOperation',
  'SpreadsheetOperation',
  'Wait',
  'EventReceive',
  'Question',
  'HumanApproval',
  'Prompt',
  'Text',
  'Json',
  'AuthorizationProbe'
]);
/** 64 identical hex chars is a create-time placeholder, never a real digest. */
const PLACEHOLDER_DIGEST = /^sha256:([0-9a-f])\1{63}$/;

export function assertExecutableGraphPlan(plan: GraphPlan): void {
  for (const kind of plan.requiredNodeKinds) {
    if (graphNodeExecutionOwner(kind) !== 'port') continue;
    if (!SERVED_PORT_KINDS.has(kind))
      throw new WorkflowAuthorityError(
        'workflow_node_kind_unsupported',
        `graph declares port node kind ${kind}, which this runtime does not execute`
      );
  }
  for (const node of plan.definition.graph.nodes) {
    if (node.kind === 'HumanApproval' && !node.config.humanApproval.approverUserIds?.length)
      throw new WorkflowAuthorityError(
        'workflow_node_input_invalid',
        `Approval ${node.id} needs explicit approvers`
      );
  }
  for (const dep of plan.definition.dependencyRequirements) {
    if (dep.kind === 'model' && PLACEHOLDER_DIGEST.test(dep.revisionDigest))
      throw new WorkflowAuthorityError(
        'model_dependency_unavailable',
        `model dependency ${dep.id} carries a placeholder revision digest`
      );
  }
}

export interface WorkflowClaimedExecution {
  readonly claimedAt: string | null;
  readonly claimedBy: string;
  readonly cancelRequestedAt: string | null;
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly runtimeAuthority: string;
  readonly runtimeRevisionId: string;
  readonly createdBy: string;
  readonly input: unknown;
  readonly triggerKind?: string;
}

interface WorkflowExecutionFullRow {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly runtimeAuthority: string;
  readonly runtimeRevisionId: string;
  readonly runtimeRevisionDigest: string;
  readonly workflowPlanDigest: string;
  readonly triggerId: string;
  readonly triggerKind: string;
  readonly createdBy: string;
  readonly status: string;
  readonly agentRunId: string;
  readonly cancelRequestedAt: string | null;
  readonly deadline: string | null;
  readonly failureCode: string;
  readonly output: unknown;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function executionView(row: WorkflowExecutionRecord): WorkflowExecutionFullRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    workflowId: row.workflowId,
    runtimeAuthority: row.runtimeAuthority,
    runtimeRevisionId: row.runtimeRevisionId,
    runtimeRevisionDigest: row.runtimeRevisionDigest,
    workflowPlanDigest: row.workflowPlanDigest,
    triggerId: row.triggerId,
    triggerKind: row.triggerKind,
    createdBy: row.createdBy,
    status: row.status,
    agentRunId: row.agentRunId,
    cancelRequestedAt: row.cancelRequestedAt,
    deadline: row.deadline,
    failureCode: row.failureCode,
    output: row.output,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function subtaskRowOf(row: WorkflowExecutionRecord): WorkflowSubtaskRow {
  return {
    executionId: row.id,
    workflowId: row.workflowId,
    status: row.status,
    failureCode: row.failureCode,
    output: row.output,
    agentRunId: row.agentRunId
  };
}

export interface WorkflowRuntimeOptions {
  platform: AgentPlatformStore;
  executions: WorkflowExecutionStore;
  graph: StoredWorkflowGraphExecutionPort;
  /** Additional host conformance gates; unsupported nodes must refuse admission. */
  assertPlan?: (plan: GraphPlan) => void;
  models: ModelCatalogStore;
  runs: RunStore;
  /** The graph-capable AgentRunService over the same ledger (or bindService). */
  service?: AgentRunService;
  workspaceId: string;
  workerId: string;
  /** Crash window after a claim without a run; then the row is re-claimable. */
  staleClaimMs?: number;
  claimBatch?: number;
  now?: () => Date;
  /**
   * US11 workflow entry: projects each submitted graph run into the
   * unified Session (root, sealed 'graph'). Called BEFORE the claim CAS
   * records the run mapping — see submitClaimed for the failure
   * discipline. Absent/null keeps the lane session-free (tests, or a
   * composition without unified-session surfaces).
   */
  sessionProjection?: WorkflowSessionProjection | null;
  /** T5: sandbox lane facts for sandbox-pinned executionRequirements. */
  sandbox?: SandboxLaneResolver | null;
  sessionComposition?: GraphSessionCompositionPort;
}

export class WorkflowRuntime {
  private readonly workflowAuthority: WorkflowAgentPinAuthority;
  private readonly executions: WorkflowExecutionStore;
  private readonly platform: AgentPlatformStore;
  private readonly reconciler: WorkflowRunReconciler;
  readonly graph: StoredWorkflowGraphExecutionPort;
  private service: AgentRunService | null;
  constructor(private readonly options: WorkflowRuntimeOptions) {
    this.service = options.service ?? null;
    this.executions = options.executions;
    this.reconciler = new WorkflowRunReconciler(options.executions, options.runs, (runId) =>
      this.requireService().cancel(runId)
    );
    this.platform = options.platform;
    this.graph = options.graph;
    this.workflowAuthority = new WorkflowAgentPinAuthority({
      store: this.platform,
      models: options.models,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox })
    });
  }

  /**
   * Wires the owning service. Its `graph` port MUST be this.graph — the
   * service advances exactly the runs this runtime claims. Composition calls
   * this once, before the first pump.
   */
  bindService(service: AgentRunService): this {
    this.service = service;
    this.graph.bindAgentModel((...args) => service.prepareGraphAgentModel(...args));
    return this;
  }

  private requireService(): AgentRunService {
    if (!this.service) throw new Error('workflow runtime service is not bound');
    return this.service;
  }

  /** Wires the agent-lane release pins (composition time, before any load). */
  withAgentPins(
    agentPins: AgentPinAuthority | null,
    agentDebug?: import('@keeco/agent-runtime').AgentDebugAuthority
  ): this {
    this.graph.withAgentPins(agentPins, agentDebug);
    return this;
  }

  /**
   * One drain pass: CAS-claim pending (or stale-claimed) rows, submit each
   * through the full standard admission path, then reconcile terminal state
   * from the ledger. Idempotent — repeated passes can never create a second
   * run for the same execution.
   */
  async pump(): Promise<void> {
    const claimed = await this.claimPending();
    for (const row of claimed) await this.submitClaimed(row);
    await this.reconcileTerminal();
    await this.propagateCancels();
  }

  /** CAS claim guarded by the predicate itself, never by the scan index. */
  private async claimPending(): Promise<WorkflowClaimedExecution[]> {
    return this.executions.claimPending({
      workerId: this.options.workerId,
      ...(this.options.now ? { now: this.options.now() } : {}),
      staleClaimMs: this.options.staleClaimMs ?? 300_000,
      limit: this.options.claimBatch ?? 8
    });
  }

  /**
   * Production admission for the execution routes: seals the workflow's
   * newest unrevoked runtime revision. `admitProductionRevision` seals a
   * client-pinned revision id instead. Both prove the revision executable
   * (chain + plan + fail-closed node admission + live model pins) and return
   * exactly the facts the caller must persist; the drain later submits under
   * the returned runtimeRevisionId, so admitted and executed content cannot
   * diverge.
   */
  async admitProduction(
    tenantId: string,
    workflowId: string,
    request?: { input: unknown }
  ): Promise<{
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  }> {
    const sealed = this.sealProductionView(
      await this.workflowAuthority.admitLatestProduction({ tenantId, workflowId }),
      request
    );
    return this.withWorkflowId(tenantId, sealed);
  }

  /** Production admission pinned to an exact (client-supplied) revision id. */
  async admitProductionRevision(
    tenantId: string,
    runtimeRevisionId: string,
    request?: { input: unknown }
  ): Promise<{
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  }> {
    const sealed = this.sealProductionView(
      await this.workflowAuthority.resolveInstalledRelease({
        tenantId,
        agentId: runtimeRevisionId
      }),
      request
    );
    return this.withWorkflowId(tenantId, sealed);
  }

  /** The owning workflow id for a sealed runtime revision (NOT NULL column). */
  private async withWorkflowId<T extends { runtimeRevisionId: string }>(
    tenantId: string,
    sealed: T
  ): Promise<T & { workflowId: string }> {
    const row = await this.platform.getWorkflowRuntimeRevision(tenantId, sealed.runtimeRevisionId);
    if (!row)
      throw new WorkflowAuthorityError(
        'workflow_runtime_revision_not_found',
        'sealed runtime revision no longer exists'
      );
    return { ...sealed, workflowId: row.workflowId };
  }

  private assertInput(plan: GraphPlan, value: unknown): void {
    try {
      validateGraphValue(
        parseGraphValue(JSON.stringify(value ?? null)),
        graphSchemaRegistry(plan.definition.graph.schemas).get(
          plan.definition.interface.inputSchemaRef
        )!
      );
    } catch {
      throw new WorkflowAuthorityError(
        'workflow_input_invalid',
        '工作流输入不符合已发布的输入格式'
      );
    }
  }

  private sealProductionView(
    view: InstalledReleaseView,
    request?: { input: unknown }
  ): {
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  } {
    if (!view.graph)
      throw new WorkflowAuthorityError('agent_graph_unsupported', 'no graph artifact');
    this.assertAdmissible(view.graph.plan);
    if (request) this.assertInput(view.graph.plan, request.input);
    return {
      runtimeRevisionId: view.release.id,
      runtimeRevisionDigest: view.release.revisionDigest,
      workflowPlanDigest: view.graph.plan.digest
    };
  }

  /**
   * Debug admission for the authoring routes: proves the debug runtime
   * revision is executable (TTL live, plan compilable, node kinds served,
   * model pins resolvable) and returns the facts to seal. Called with the
   * debug revision id the authoring surface already persisted.
   */
  async admitDebug(
    tenantId: string,
    debugRevisionId: string,
    request?: { input: unknown }
  ): Promise<{ workflowPlanDigest: string }> {
    const view = await this.workflowAuthority.resolveInstalledRelease({
      tenantId,
      agentId: debugRevisionId
    });
    if (!view.graph)
      throw new WorkflowAuthorityError('agent_graph_unsupported', 'no graph artifact');
    this.assertAdmissible(view.graph.plan);
    if (request) this.assertInput(view.graph.plan, request.input);
    return { workflowPlanDigest: view.graph.plan.digest };
  }

  /**
   * Submits one claimed execution through the standard submission path. The
   * durable idempotency key `workflow:{executionId}` makes a crash between
   * claim and submit converge to ONE run; a submission refusal is a durable
   * terminal failure of the execution, never a silent reset to pending.
   */
  async submitClaimed(row: WorkflowClaimedExecution): Promise<void> {
    if (row.cancelRequestedAt !== null) {
      await this.executions.finishClaim(row, { status: 'cancelled' });
      return;
    }
    const principal: ExecutionPrincipal = {
      tenantId: row.tenantId,
      workspaceId: this.options.workspaceId,
      subject: { kind: 'user', id: row.createdBy },
      source: 'automation',
      delegatedBy: null
    };
    let runId: string | null;
    // The session projection after the admission try reads the sealed view
    // and revision id — the catch always returns, so on the only path that
    // reaches it both are definitely assigned.
    const agentId = row.runtimeRevisionId;
    let view: InstalledReleaseView;
    try {
      // Both lanes submit under the SEALED runtime revision id — the stable
      // execution identity. The resolver proves that exact revision's chain
      // (unrevoked); "latest" is only ever consulted at admission.
      view = await this.workflowAuthority.resolveInstalledRelease({
        tenantId: row.tenantId,
        agentId
      });
      if (!view.graph)
        throw new WorkflowAuthorityError('agent_graph_unsupported', 'no graph artifact');
      this.assertAdmissible(view.graph.plan);
      this.assertInput(view.graph.plan, row.input);
      const outcome = await this.requireService().submit(
        {
          idempotencyKey: `${WORKFLOW_IDEMPOTENCY_PREFIX}${row.id}`,
          // Small identity marker only — the authoritative input is the
          // sealed workflow_executions.input the graph port loads.
          prompt: JSON.stringify({ workflowExecutionId: row.id })
        },
        {
          principal,
          agent: { agentId, installationId: view.installation.id },
          // The run stays pending: this port proves an execution row by
          // agent_run_id, which the CAS below records — inline initialization
          // inside submit() would run before that mapping exists and fall
          // over its own "cannot fall back" guard. The worker tick's
          // recover/dispatch (same pump loop) advances the pending run.
          deferInitialization: true
        }
      );
      if (outcome.outcome === 'refused') {
        await this.failClaim(row, outcome.reason, outcome.message);
        return;
      }
      if (outcome.outcome === 'conflict') {
        await this.failClaim(
          row,
          'workflow_idempotency_conflict',
          'the durable workflow run key resolved to a different submission'
        );
        return;
      }
      runId = outcome.run.id;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      await this.failClaim(
        row,
        typeof code === 'string' && code !== '' ? code : 'workflow_admission_failed',
        error instanceof Error ? error.message : 'workflow admission failed'
      );
      return;
    }
    if (runId === null) return;
    // US11 workflow entry (migration map §2): project the submitted graph
    // run into the unified Session BEFORE the claim CAS records the run
    // mapping — deliberately outside the admission try above. Ordered this
    // way, a projection failure (or a CAS failure) propagates to the
    // pump's fault-isolated catch and the claim stays un-recorded: the
    // stale-claim window re-claims the row, the durable `workflow:{id}`
    // key converges the re-submit to the SAME run, and the projection
    // re-runs idempotently. A projection failure therefore never fails the
    // execution and never double-submits. (The previous shape routed a CAS
    // error into failExecution — terminally failing an execution whose run
    // already existed; that path now converges instead.)
    await this.projectSubmittedExecution(row, runId, {
      planDigest: view.graph.plan.digest,
      definitionDigest: view.graph.plan.definitionDigest,
      planVersion: view.graph.plan.version,
      nodeCount: view.graph.plan.nodes.length,
      runtimeRevisionId: agentId,
      runtimeRevisionDigest: view.release.revisionDigest
    });
    // CAS: only a process that still owns the un-submitted claim records
    // the mapping. The idempotency key means any late double-submit
    // resolves to the same run id anyway.
    await this.executions.attachRun(row, runId);
  }

  /** Session projection seam; a no-op when the composition has none. */
  private async projectSubmittedExecution(
    row: WorkflowClaimedExecution,
    runId: string,
    graph: {
      planDigest: string;
      definitionDigest: string;
      planVersion: string;
      nodeCount: number;
      runtimeRevisionId: string;
      runtimeRevisionDigest: string;
    }
  ): Promise<void> {
    const projection = this.options.sessionProjection;
    if (!projection) return;
    await projection.projectSubmittedExecution({
      executionId: row.id,
      tenantId: row.tenantId,
      workspaceId: this.options.workspaceId,
      workflowId: row.workflowId,
      createdBy: row.createdBy,
      runId,
      ...(row.runtimeAuthority === 'debug' || row.triggerKind === 'manual'
        ? { userInput: row.input }
        : {}),
      graph
    });
  }

  /**
   * Fail-closed admission scan over the driver's own node classification:
   * only assembled node kinds are admitted before a Run exists. Additional
   * host gates can narrow that set. Pure data and control kinds are settled by
   * the deterministic reducer/driver. A placeholder model revision digest
   * (64 identical hex chars) is a create-time artifact and never executable.
   */
  private assertAdmissible(plan: GraphPlan): void {
    this.options.assertPlan?.(plan);
    assertExecutableGraphPlan(plan);
  }

  reconcileTerminal(limit?: number): Promise<void> {
    return this.reconciler.reconcileTerminal(limit);
  }

  propagateCancels(limit?: number): Promise<void> {
    return this.reconciler.propagateCancels(limit);
  }

  requestCancel(tenantId: string, executionId: string): Promise<boolean> {
    return this.reconciler.requestCancel(tenantId, executionId);
  }

  // -- T4 workflow sub-task lane ----------------------------------------------

  /**
   * Converge lookup for a parent tool call's existing sub-task (by delivery
   * key). A replayed dispatch resumes the SAME execution instead of counting
   * against the per-run limit or creating a second row.
   */
  async findSubtask(
    tenantId: string,
    parentRunId: string,
    callId: string
  ): Promise<WorkflowSubtaskRow | null> {
    const row = await this.executions.findDelivery(
      tenantId,
      subtaskDeliveryKey(parentRunId, callId)
    );
    return row ? subtaskRowOf(row) : null;
  }

  /**
   * T4: creates (or converges to) the sub-task execution row for one parent
   * tool call. The INSERT carries the SEALED pin's revision identity — never
   * a fresh admission — so the row executes exactly what the binding sealed;
   * the pump's submitClaimed re-proves the chain before any node runs. The
   * delivery key `agent-task:{parentRunId}:{callId}` makes a raced insert
   * converge to the SAME row (重复提交统一收敛).
   */
  async createSubtask(input: {
    tenantId: string;
    createdBy: string;
    parentRunId: string;
    callId: string;
    pin: BoundWorkflowTask;
    payload: unknown;
  }): Promise<WorkflowSubtaskRow> {
    const view = await this.workflowAuthority.resolveInstalledRelease({
      tenantId: input.tenantId,
      agentId: input.pin.runtimeRevisionId
    });
    const plan = view.graph?.plan;
    const admitted = await this.admitProductionRevision(
      input.tenantId,
      input.pin.runtimeRevisionId
    );
    if (
      !plan ||
      admitted.workflowId !== input.pin.workflowId ||
      admitted.runtimeRevisionDigest !== input.pin.runtimeRevisionDigest ||
      admitted.workflowPlanDigest !== input.pin.workflowPlanDigest
    )
      throw new WorkflowAuthorityError('workflow_task_pin_invalid', '工作流版本与固定配置不一致');
    this.assertInput(plan, input.payload);
    const { execution } = await this.executions.create({
      tenantId: input.tenantId,
      createdBy: input.createdBy,
      workflowId: input.pin.workflowId,
      runtimeAuthority: 'production',
      runtimeRevisionId: input.pin.runtimeRevisionId,
      runtimeRevisionDigest: input.pin.runtimeRevisionDigest,
      workflowPlanDigest: input.pin.workflowPlanDigest,
      triggerId: input.callId,
      triggerKind: 'manual',
      input: input.payload ?? null,
      deliveryKey: subtaskDeliveryKey(input.parentRunId, input.callId),
      parentRunId: input.parentRunId
    });
    return subtaskRowOf(execution);
  }

  async subtaskStatus(tenantId: string, executionId: string): Promise<WorkflowSubtaskRow | null> {
    const row = await this.executions.get(tenantId, executionId);
    return row ? subtaskRowOf(row) : null;
  }

  async countSubtasks(tenantId: string, parentRunId: string): Promise<number> {
    return this.executions.countSubtasks(tenantId, parentRunId);
  }

  private async failClaim(
    row: WorkflowClaimedExecution,
    code: string,
    message: string
  ): Promise<void> {
    await this.executions.finishClaim(row, {
      status: 'failed',
      failureCode: `${code}:${message}`.slice(0, 512)
    });
  }

  /** Human attention is a current interaction projection, not another execution state. */
  attention(tenantId: string, userId: string, executionIds: string[]) {
    return this.graph.interactions.attention(tenantId, userId, executionIds);
  }

  /** Observation projection for B09 — real ledger facts only. */
  async observe(
    tenantId: string,
    executionId: string
  ): Promise<{
    execution: WorkflowExecutionFullRow;
    nodeRuns: Record<string, unknown>[];
    timeline: Record<string, unknown>[];
    checkpoints: Record<string, unknown>[];
    waits: Record<string, unknown>[];
    humanTasks: Record<string, unknown>[];
    effects: Record<string, unknown>[];
    summary: Record<string, unknown>;
  } | null> {
    const raw = await this.executions.get(tenantId, executionId);
    if (!raw) return null;
    const row = executionView(raw);
    if (row.agentRunId === '')
      return {
        execution: row,
        nodeRuns: [],
        timeline: [{ kind: 'execution', status: row.status }],
        checkpoints: [],
        waits: [],
        humanTasks: [],
        effects: [],
        summary: { nodeCount: 0, unifiedStatus: row.status }
      };
    const run = await this.options.runs.getRun(row.agentRunId);
    if (!run)
      return {
        execution: row,
        nodeRuns: [],
        timeline: [],
        checkpoints: [],
        waits: [],
        humanTasks: [],
        effects: [],
        summary: {}
      };
    const calls = await this.options.runs.listCalls(row.agentRunId);
    const events = await workflowRunEvents(this.options.runs, row.agentRunId);
    const checkpoints = await this.options.runs.listCheckpoints(row.agentRunId, 50);
    const plan = await this.graph.sealedPlan(raw);
    const nodeRuns = workflowNodeRuns(run, calls, events, plan);
    const timeline = events.map((event) => ({
      kind: 'execution',
      eventId: event.eventId,
      type: event.type,
      at: event.occurredAt.toISOString()
    }));
    const interactions = await this.graph.interactions.observe(
      tenantId,
      executionId,
      row.agentRunId
    );
    // Reducer facts use the graph request key. Older executions only have call IDs.
    const nodeRunIds = new Set(nodeRuns.map((node) => node.id));
    const nodeRunByCall = new Map(
      calls.map((call) => [
        call.id,
        nodeRunIds.has(call.idempotencyKey) ? call.idempotencyKey : call.id
      ])
    );
    for (const effect of interactions.effects) {
      const nodeRunId = nodeRunByCall.get(String(effect.id));
      if (nodeRunId) effect.nodeRunId = nodeRunId;
    }
    const waitingNodeIds = new Set(
      [...interactions.waits, ...interactions.humanTasks]
        .filter((item) => item['status'] === 'pending')
        .map((item) => item['nodeRunId'])
    );
    for (const node of nodeRuns)
      if (node.status === 'running' && waitingNodeIds.has(node.id)) node.status = 'waiting';
    const failedCount = nodeRuns.filter((node) => node.status === 'failed').length;
    const runningCount = nodeRuns.filter((node) => node.status === 'running').length;
    const retryCount = nodeRuns.filter((node) => node.attemptNumber > 1).length;
    const summary = {
      nodeCount: nodeRuns.length,
      runningCount,
      waitingCount: [...interactions.waits, ...interactions.humanTasks].filter(
        (row) => row['status'] === 'pending'
      ).length,
      failedCount,
      retryCount,
      checkpointCount: checkpoints.length,
      effectCount: interactions.effects.length,
      selectedPathIds: [] as string[],
      unifiedStatus:
        row.cancelRequestedAt !== null && row.status === 'running' ? 'cancelling' : row.status
    };
    return {
      execution: row,
      ...interactions,
      nodeRuns: nodeRuns.map((node) => ({ ...node })),
      timeline,
      checkpoints: checkpoints.map((checkpoint) => ({
        id: checkpoint.id,
        generation: checkpoint.generation,
        reason: checkpoint.reason,
        createdAt: checkpoint.createdAt.toISOString()
      })),
      summary
    };
  }

  /** Result projection: the sealed terminal output of a succeeded execution. */
  async result(
    tenantId: string,
    executionId: string
  ): Promise<{
    executionId: string;
    status: string;
    outputs: { nodeId: string; nodeKind: string; payload: unknown }[];
  } | null> {
    const raw = await this.executions.get(tenantId, executionId);
    if (!raw) return null;
    const row = executionView(raw);
    if (row.status !== 'succeeded' || row.output === null)
      return { executionId: row.id, status: row.status, outputs: [] };
    return {
      executionId: row.id,
      status: row.status,
      outputs: [{ nodeId: 'end', nodeKind: 'End', payload: row.output }]
    };
  }
}

/** PostgreSQL composition over the shared runtime; keeps existing API/worker entrypoints. */
export class PgWorkflowRuntime extends WorkflowRuntime {
  constructor(
    options: Omit<WorkflowRuntimeOptions, 'platform' | 'executions' | 'graph'> & {
      pool: Pool;
      workflowDecision?: WorkflowDecision;
    }
  ) {
    const platform = new SqlAgentPlatformStore(postgresEngine(options.pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const executions = new SqlWorkflowExecutionStore(
      postgresEngine(options.pool, { detached: true })
    );
    super({
      ...options,
      platform,
      executions,
      graph: new WorkflowGraphExecutionPort({
        pool: options.pool,
        ...(options.workflowDecision ? { workflowDecision: options.workflowDecision } : {}),
        agentPins: null,
        artifacts: new StoredWorkflowGraphArtifacts(platform, executions),
        ...(options.sessionComposition ? { sessionComposition: options.sessionComposition } : {}),
        ...(options.now ? { now: options.now } : {})
      })
    });
  }
}

// ---------------------------------------------------------------------------
// Cordis assembly
// ---------------------------------------------------------------------------

/**
 * The workflow graph run host: a SECOND AgentRunService over the SAME
 * ledger/store whose `graph` port is the workflow adapter. Its canServeRun
 * admits ONLY graph-bound runs, so the main loop service (which excludes
 * them) and this service partition cleanly; whichever process holds the
 * lease advances the run, and state lives only in the ledger.
 */
export class WorkflowRunHost extends Service {
  readonly runs: AgentRunService;
  readonly runtime: PgWorkflowRuntime;
  /** Set by release(); entrypoints confirm it before ending their pools. */
  released = false;

  constructor(
    ctx: Context,
    options: AgentRunServiceOptions & {
      pool: Pool;
      workflowDecision?: WorkflowDecision;
      models: ModelCatalogStore;
      workspaceId: string;
      /** Release pins for the installed graph-AGENT lane. */
      agentPins?: AgentPinAuthority | null;
      agentDebug?: import('@keeco/agent-runtime').AgentDebugAuthority;
      sessionComposition?: GraphSessionCompositionPort;
      /** US11: unified-Session projection for submitted graph runs. */
      sessionProjection?: WorkflowSessionProjection | null;
      /** T5: sandbox lane facts for sandbox-pinned executionRequirements. */
      sandbox?: SandboxLaneResolver | null;
    }
  ) {
    super(ctx, 'workflowRuns');
    const {
      pool,
      models,
      workspaceId,
      agentPins,
      agentDebug,
      sessionComposition,
      workflowDecision,
      sessionProjection,
      sandbox,
      ...serviceOptions
    } = options;
    // The service's graph port IS the runtime's port — that identity is the
    // whole composition: the service advances exactly the runs this runtime
    // claims, and the runtime submits exactly through this service.
    this.runtime = new PgWorkflowRuntime({
      pool,
      models,
      runs: serviceOptions.store,
      ...(workflowDecision ? { workflowDecision } : {}),
      ...(sessionComposition ? { sessionComposition } : {}),
      workspaceId,
      workerId: serviceOptions.workerId ?? 'workflow-runtime',
      ...(serviceOptions.leaseTtlMs !== undefined
        ? { staleClaimMs: serviceOptions.leaseTtlMs * 3 }
        : {}),
      ...(sessionProjection !== undefined ? { sessionProjection } : {}),
      ...(sandbox !== undefined ? { sandbox } : {})
    });
    this.runs = new AgentRunService({
      ...serviceOptions,
      graph: this.runtime.graph
    });
    this.runtime.bindService(this.runs).withAgentPins(agentPins ?? null, agentDebug);
  }

  async release(): Promise<void> {
    await this.runs.quiesce();
    this.released = true;
  }
}

export function createWorkflowRunsPlugin(
  options: Omit<AgentRunServiceOptions, 'context' | 'defaultBudget' | 'driver'> & {
    workflowDecision?: WorkflowDecision;
    sessionComposition?: GraphSessionCompositionPort;
    pool: Pool;
    models: ModelCatalogStore;
    workspaceId: string;
    agentPins?: AgentPinAuthority | null;
    agentDebug?: import('@keeco/agent-runtime').AgentDebugAuthority;
    /** US11: unified-Session projection for submitted graph runs. */
    sessionProjection?: WorkflowSessionProjection | null;
    /** T5: sandbox lane facts for sandbox-pinned executionRequirements. */
    sandbox?: SandboxLaneResolver | null;
  }
): Plugin.Object {
  return {
    name: 'keeco-workflow-runs',
    inject: ['agentDriver', 'budget', 'agentContext'],
    apply(ctx) {
      const host = new WorkflowRunHost(ctx, {
        ...options,
        context: ctx.agentContext,
        defaultBudget: ctx.budget.defaultRunBudget,
        driver: ctx.agentDriver.strategy
      });
      ctx.effect(() => () => host.release(), 'keeco-workflow-runs');
    }
  };
}

/**
 * Composition helper: the workflow binding authority reuses the caller's
 * binding dependencies with `agents` swapped for the workflow authority —
 * one admission semantics, two release-pin sources (agents vs workflows).
 */
export function workflowBindingAuthority(
  deps: Omit<ExecutionBindingAuthorityDeps, 'agents'>,
  agents: AgentPinAuthority
): ExecutionBindingAuthority {
  return new ExecutionBindingAuthority({ ...deps, agents });
}
