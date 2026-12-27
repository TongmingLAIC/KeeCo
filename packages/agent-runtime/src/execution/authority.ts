import { modelDispatchDigest } from '@keeco/agent-protocol';
import {
  assetLocalization,
  retiredApplicationPrefix,
  sameLocalOwnerExecutionAuthority,
  sessionPluginSelectionKey,
  type AssetLocalization
} from '@keeco/contracts';
import type { SessionPluginSelection } from '@keeco/contracts';
import type { RunSubmit } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import { runBudgetSchema, researchCapabilities, type AgentResearch } from '@keeco/contracts';
import { verifyGraphPlan } from '../graph/plan.js';
import type { GraphPlan } from '../graph/plan-types.js';
import { stableJSON } from '../graph/snapshot.js';
import { GRAPH_BINDING_VERSION, modelForBoundCall, type BoundGraph } from './graph-binding.js';
import { compileGenerationParameters } from '@keeco/model-adapters/providers/generation-parameters';
import type {
  DispatchRevalidation,
  DispatchRefusal,
  ExecutionBinding,
  ExecutionPrincipal,
  SubmissionRefusal,
  SubmissionResolution
} from './binding.js';
import {
  BINDING_COMPILER_VERSION,
  buildExecutionBinding,
  inheritsSessionCapabilities,
  isBindingIntact,
  isOnDemandSessionTool,
  executionValueDigest,
  modelSemanticDigest
} from './binding.js';
import { assertBoundApplicationSources, type BoundApplicationSource } from './binding.js';
import type {
  BoundAgent,
  BoundModel,
  BoundPlugin,
  BoundSkill,
  BoundTool,
  BoundWorkflowTask,
  ServiceScopeCeiling,
  TargetRequirements
} from './binding.js';
import type {
  SubmissionResolver,
  DispatchRevalidator,
  AgentSubmissionReference,
  ModelSubmissionReference
} from './resolver.js';
import { DEFAULT_RUN_BUDGET } from '../service.js';
import {
  ModelParameterError,
  parameterProfileOf,
  parameterProfileDigest,
  lowestEffort,
  resolveModelParameters,
  requestedModelParameters
} from '@keeco/model-adapters/providers/parameters';
import { sessionParameterDefaults } from '@keeco/contracts/omniroute/model-parameters';
import {
  matchesAgentSelection,
  matchesModelSelection,
  type CatalogSkillSelection
} from './resolver.js';
import {
  MODEL_CAPABILITY_ID,
  PLUGIN_CAPABILITY_PREFIX,
  WORKFLOW_TASK_CAPABILITY_ID,
  admissibleCapabilityTarget,
  pluginCapabilityId,
  type ExecutionTarget,
  type ToolCapability
} from './target.js';
import { PluginExecutionTarget } from './plugin-target.js';
import type { DispatchClaim, RunScope } from '../store/port.js';

function declaredPluginOperations(capability: {
  readonly inputSchema?: Record<string, unknown>;
}): readonly string[] | null {
  const properties = capability.inputSchema?.['properties'];
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties))
    return null;
  const operation = (properties as Record<string, unknown>)['operation'];
  if (typeof operation !== 'object' || operation === null || Array.isArray(operation)) return null;
  const values = (operation as Record<string, unknown>)['enum'];
  return Array.isArray(values) && values.every((value) => typeof value === 'string')
    ? values
    : null;
}

/**
 * E01 production execution-binding authority — the DOMAIN admission compiler
 * shared by every transport (HTTP submission, WS commands, worker recovery).
 * It lives in the agent-runtime package (not the API) so all consumers see the
 * same facts; the API layer keeps principal extraction, error mapping and
 * dependency assembly only.
 *
 * The authority composes READ services of the owning domains through
 * deliberately structural ports: the real services satisfy them as-is, tests
 * stub them without a database, and this module never reaches into another
 * domain's private state or acquires a package dependency on it.
 *
 * Fail-closed everywhere: a missing model authority refuses
 * every authenticated submission — the development echo stand-in exists only
 * in the documented trusted-local profile (no identity, no resolver), never
 * as an automatic downgrade of an authenticated deployment. Release
 * configuration is honored, not ignored: an installed agent whose spec
 * declares model/skill/plugin dependencies executes exactly those revisions
 * or is refused.
 */

// ---------------------------------------------------------------------------
// Structural read ports
// ---------------------------------------------------------------------------

/** What the authority needs from identity (account liveness). */
export interface AuthorityAccountView {
  readonly status: string;
}

export interface AccountAuthority {
  resourcesAvailable?(
    principal: ExecutionPrincipal,
    resources: readonly (
      | { kind: 'Agent'; id: string; releaseId: string }
      | { kind: 'Workflow'; id: string }
      | { kind: 'Skill'; id: string; revisionId: string; installationId?: string }
    )[]
  ): Promise<boolean>;
  toolAvailable?(principal: ExecutionPrincipal, tool: BoundTool): Promise<boolean>;
  /** Account row or null; throws when the authority itself fails. */
  userById(userId: string): Promise<AuthorityAccountView | null>;
  /** Live transport authority for device-origin runs, including tool-only steps. */
  resourceProofActive?(principal: ExecutionPrincipal): Promise<boolean>;
}

/**
 * E01 round-5: service subjects are NOT bootstrap-minted by default. A
 * protocol-external service account (A2A, scheduler, future workers) must be
 * authorized by a real service-account authority; when none is wired every
 * service-kind subject is refused explicitly instead of silently passing as a
 * "documented" bootstrap user.
 *
 * E01 round-9: the port is SCOPE-AWARE — the read is
 * tenant-bound and returns the account's current five-dim scope ceiling, and
 * a credential-liveness probe answers whether the sealed non-secret
 * credential reference still authorizes the account. Identity's
 * `ServiceAccountAuthority.read({tenantId, subjectId})` satisfies `read`
 * structurally as-is; `isCredentialActive` is composed at the API edge over
 * the gateway key store's tenant-scoped `findById`.
 */
export interface AuthorityServiceAccountView extends ServiceScopeCeiling {
  readonly status: string;
}

export interface ServiceAccountLivenessAuthority {
  /**
   * Same-tenant service-account facts (status + current scope ceiling), or
   * null when unknown; throws when the authority itself fails.
   */
  read(input: {
    readonly tenantId: string;
    readonly subjectId: string;
  }): Promise<AuthorityServiceAccountView | null>;
  /**
   * Credential liveness by the binding's SEALED non-secret reference: false
   * once revoked/deleted/expired or no longer bound to this account. Machine-
   * authorized bindings require this probe — when a deployment wires the
   * account read but cannot probe credentials, machine-credential runs fail
   * closed instead of passing un-revalidated.
   */
  isCredentialActive(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly credentialRef: string;
  }): Promise<boolean>;
}

/**
 * The release configuration view of an installed agent: the installation →
 * release → revision → candidate → decision chain plus the canonical spec and
 * the durable candidate-configuration resolution (model/skill/plugin pins).
 * Field names mirror the agent-platform domain so its records satisfy the
 * structural shapes directly.
 */
export interface ReleaseSpecView {
  readonly capabilityPolicy?: 'session' | undefined;
  readonly research?: AgentResearch;
  readonly authoringExecution?: import('@keeco/contracts').AuthoringExecution;
  readonly workflowId?: string;
  readonly connectorBindings?: readonly import('@keeco/contracts').SessionConnectorSelection[];
  /** Server-proven published instruction bytes; never Session/user reference text. */
  readonly instructions?: { readonly system: string };
  readonly executionRequirements: {
    readonly networkPolicy: string;
    readonly deploymentTarget?: string;
    readonly sandboxProvider?: string;
    /**
     * Graph definitions carry their own wall-clock and node-run
     * budgets plus an optional sandbox pin. graphPins compares this view
     * byte-for-byte against the sealed plan's definition, so a producer over
     * a graph spec must project them verbatim — never a filtered subset.
     */
    readonly maxWallTimeSeconds?: number;
    readonly maxNodeRuns?: number;
    readonly sandbox?: boolean;
  };
  readonly pluginBindings: readonly {
    readonly id: string;
    readonly pluginDependencyId: string;
    readonly operations: readonly string[];
    readonly packageSource?:
      { readonly installationHandle: string; readonly componentKey: string } | undefined;
  }[];
  readonly dependencyRequirements: readonly {
    readonly id: string;
    readonly kind: string;
    readonly revisionDigest: string;
  }[];
}

export interface ReleaseConfigurationView {
  /** Exact non-secret route semantics selected by the durable release closure. */
  readonly models: readonly (ResolvedModelView & {
    readonly dependencyId: string;
    readonly modelId: string;
    readonly revisionDigest: string;
  })[];
  /** Dependency id → pinned skill revision (agent-platform dependency pin). */
  readonly skills: readonly {
    readonly dependencyId: string;
    readonly revisionId: string;
    readonly revisionDigest: string;
  }[];
  /** Dependency id → resolved plugin (agent-platform candidate resolution). */
  readonly plugins: readonly {
    readonly bindingId?: string;
    readonly dependencyId: string;
    readonly pluginKey: string;
    /** Exact candidate resolution; optional only for historical release views. */
    readonly resolutionDigest?: string;
    readonly definitionRevisionDigest: string;
    readonly allowedOperations: readonly string[];
    /** Exact provider/source closure selected by candidate resolution. */
    readonly provider?: NonNullable<BoundPlugin['provider']>;
  }[];
  /**
   * T4: sealed workflow sub-task pins (§5.1.3 接纳时固定工作流配置). Optional
   * and absent on historical release views, so their sealed digests stay valid;
   * a view that carries pins must produce exactly one workflow.task tool.
   */
  readonly workflows?: readonly BoundWorkflowTask[];
}

export interface InstalledReleaseView {
  /** A workflow shares this resolver, but its runtime revision is not an Agent grant. */
  readonly resource?: { kind: 'Workflow'; id: string } | { kind: 'debug' | 'personal' };
  readonly storeInstallation?: BoundAgent['storeInstallation'];
  /** Exact Skill components admitted in the same installation graph. */
  readonly installedSkills?: readonly BoundSkill[];
  /** Only supplied after the owning domain verifies a versioned graph artifact. */
  readonly graph?: {
    readonly plan: GraphPlan;
    readonly artifactRevisionDigest: string;
    /** Verified artifact runtime placement, distinct from workload container settings. */
    readonly runtimeRequirements: TargetRequirements;
  };
  readonly installation: {
    readonly id: string;
    readonly version: number;
    readonly releaseId: string;
  };
  readonly release: {
    readonly id: string;
    readonly revisionId: string;
    readonly revisionDigest: string;
  };
  readonly revision: {
    readonly id: string;
    readonly revisionDigest: string;
    readonly candidateId: string | null;
  };
  readonly candidate: {
    readonly id: string;
    readonly candidateDigest: string;
    readonly behaviorDigest: string;
    readonly compilerVersion: string;
  };
  readonly decision: { readonly id: string };
  readonly spec: ReleaseSpecView;
  /** Durable candidate-configuration resolution; null when none exists. */
  readonly configuration: ReleaseConfigurationView | null;
}

export type GraphConfigurationView = Pick<InstalledReleaseView, 'spec' | 'configuration' | 'graph'>;
export interface AgentDebugAuthority {
  resolve(
    principal: ExecutionPrincipal,
    reference: import('./binding.js').BoundAgentDebug
  ): Promise<GraphConfigurationView>;
  /**
   * T8 execution-lease revalidation for an ALREADY-admitted debug run
   * (inheritance resume, recovery, dispatch claims): same proof core as
   * resolve() but WITHOUT the new-admission time window, so a long task does
   * not fail mid-flight when its snapshot ages out of fresh admission.
   * Optional for structural compatibility; the fallback (resolve) keeps
   * fail-closed behavior. Revocation checks must stay immediate either way.
   */
  revalidateForExecution?(
    principal: ExecutionPrincipal,
    reference: import('./binding.js').BoundAgentDebug
  ): Promise<GraphConfigurationView>;
}

export interface AgentPinAuthority {
  /** Retain an already verified store pin through the original ledger commit. */
  withBindingCommitGuard?<T>(
    principal: ExecutionPrincipal,
    pin: BoundAgent,
    task: () => Promise<T>,
    options?: { newAdmission: boolean }
  ): Promise<T>;
  /**
   * Resolves the installed release of an agent, honoring the installation's
   * releaseId pin and proving the whole digest chain. Throws an error carrying
   * a domain `code` property on typed failure.
   */
  resolveInstalledRelease(input: {
    tenantId: string;
    agentId: string;
    installationId?: string;
    installationRevisionId?: string;
    principal?: ExecutionPrincipal;
    /** Existing sealed execution only; new submissions never supply this pin. */
    pinned?: BoundAgent;
    workflowPins?: readonly import('./binding.js').BoundWorkflowTask[];
  }): Promise<InstalledReleaseView>;
}

/** Typed model-authority failure → lean refusal reasons. */
export type ModelAuthorityFailure =
  'model_not_authorized' | 'model_unavailable' | 'authority_failed';

export class ModelAuthorityError extends Error {
  constructor(
    readonly code: ModelAuthorityFailure,
    message: string
  ) {
    super(message);
    this.name = 'ModelAuthorityError';
  }
}

/** The non-secret semantics of one authorized model resolution. */
export interface ResolvedModelView {
  readonly routing?: NonNullable<BoundModel['routing']>;
  readonly modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
  readonly enterpriseProvided?: boolean;
  readonly protocolCapabilities?: unknown;
  readonly modelCatalogId: string | null;
  readonly routeId: string | null;
  readonly providerId: string;
  readonly routeProtocol: string;
  readonly upstreamModelId: string;
  readonly providerBaseUrl: string;
  /** Calls may move to another service. Parameters sealed for one service pin them to it. */
  readonly failover?: boolean;
}

/**
 * The model authority: catalog lookup + authorization policy. Implemented by
 * an adapter over the model-gateway (this package must not depend on it —
 * model-gateway already depends on agent-runtime for the provider client).
 */
export interface ModelAuthority {
  /** Resolves and authorizes one identifier for a principal. */
  resolveAuthorized(
    principal: {
      tenantId: string;
      userId: string;
      accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
    },
    identifier: string,
    /** When sealed, select this exact catalog row; never retry by name. */
    catalogId?: string | null,
    ingressProtocol?: string,
    useOptionalParameters?: boolean
  ): Promise<ResolvedModelView>;
  /** The principal's default model identifier, or null when none resolves. */
  defaultIdentifier(principal: {
    tenantId: string;
    userId: string;
    accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
  }): Promise<string | null>;
}

/**
 * Verified skill revision view: the digests the skills domain guarantees.
 * `entryContentDigest` is the byte digest of the entry instruction document —
 * sha256 of the v1 inline instructionTemplate, or the v2 SKILL.md asset's
 * contentDigest — recomputed by the adapter from the stored manifest.
 */
export interface SkillRevisionView extends AssetLocalization {
  readonly sourceTrust?: 'hub' | 'external';
  readonly standardPlugin?: true;
  readonly pluginMember?: true;
  /** Immutable domain provenance. External imports require the matching store
   * installation at selection AND every later byte/dispatch consumption. */
  readonly storePublication?: {
    readonly itemId: string;
    readonly versionId: string;
    readonly artifactDigest: string;
  };
  /** Identity and content of the owning domain's exact publication reference. */
  readonly publicationDigest?: string | null;
  readonly skillId: string;
  readonly status: string;
  readonly revoked: boolean;
  /**
   * B07/V92: the owning SKILL record's lifecycle status ('active' /
   * 'archived'), when the authority reports it. Archiving withdraws the
   * skill from NEW seals; existing sealed pins are frozen (bytes + source).
   */
  readonly skillStatus?: string;
  readonly sourceDigest: string;
  readonly manifestDigest: string | null;
  readonly entryContentDigest: string | null;
  /** Plugins that must be enabled before a new seal. Empty means no plugin dependency. */
  readonly pluginKeys?: readonly string[];
}

/**
 * Verified instruction CONTENT for assembly: the entry document
 * the run actually executes — the v1 inline instructionTemplate, or the v2
 * entry asset bytes read through the authorized artifact plane with content,
 * size and closure digests re-verified at read time. Digests must equal the
 * revision view's; a mismatch is a refusal, never silently assembled bytes.
 */
export interface SkillInstructionView {
  readonly sourceTrust?: 'hub' | 'external';
  readonly manifestDigest: string;
  readonly entryContentDigest: string;
  readonly schemaVersion: string;
  /** Verified entry document bytes as UTF-8 text (verbatim). */
  readonly text: string;
}

type SkillInstallation = Pick<
  import('@keeco/contracts').PluginComponentBinding,
  'installationId' | 'controlVersion' | 'packageDigest'
>;

export interface SkillAuthority {
  assertStandardRevision?(
    principal: ExecutionPrincipal,
    revisionId: string
  ): Promise<SkillInstallation & { standalone: boolean }>;
  resolveInstallation?(
    principal: ExecutionPrincipal,
    installationId: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill>;
  /** Current owner, installation admission, source and exact sealed-content checks. */
  assertInstallation?(principal: ExecutionPrincipal, skill: BoundSkill): Promise<void>;
  getReference?(
    tenantId: string,
    revisionId: string,
    path: string,
    context: {
      signal?: AbortSignal;
      pinned: { manifestDigest: string; entryContentDigest: string };
    }
  ): Promise<{ text: string; path: string; contentDigest: string; manifestDigest: string }>;

  /** Revision view; throws when the lookup itself fails. */
  getRevision(tenantId: string, revisionId: string): Promise<SkillRevisionView>;
  /**
   * Verified instruction content; throws (code-carrying) when the authority
   * fails or the bytes are missing/unverifiable — metadata being 'ready' is
   * never accepted as a substitute for actually reading the bytes.
   */
  getInstruction(
    tenantId: string,
    revisionId: string,
    /**
     * E01 round-7: dispatch-time cancellation, relayed to the byte read.
     * B07/V92: `pinned` names a SEALED pin's digests — the read then serves
     * the frozen bytes of a since-revoked revision (revocation is a flag
     * flip; the digest equality is the freeze proof) instead of refusing.
     */
    context?: {
      signal?: AbortSignal;
      pinned?: { manifestDigest: string; entryContentDigest: string };
    }
  ): Promise<SkillInstructionView>;
}

/**
 * Best-effort skill-use telemetry backed by REAL execution evidence (§7.5 of
 * the 2026-10-01 Skill Hub handoff). 'read' fires when verified instruction
 * bytes are served into a run's dispatch assembly; 'applied' fires when the
 * sealed pin is accepted into that assembly — the ledger's run row (which
 * persists the pin) is the adoption evidence, so a fact never precedes its
 * proof. Facts are emitted AFTER the underlying operation succeeded and are
 * fire-and-forget: a recorder failure (including a thrown error) must never
 * affect admission or dispatch, which is why the authority swallows it.
 */
/** One use fact — named so inline recorders (worker/app composition) can be
 *  explicitly typed where no contextual type reaches them. */
export interface SkillUseFact {
  readonly referenceDigests?: readonly string[];
  readonly useKind: 'read' | 'applied';
  readonly tenantId: string;
  readonly principal: { readonly kind: 'user' | 'service'; readonly id: string } | null;
  readonly runId: string | null;
  readonly skillId: string;
  readonly revisionId: string;
  readonly manifestDigest: string | null;
  readonly entryContentDigest: string | null;
}

export interface SkillUseRecorder {
  record(fact: SkillUseFact): Promise<void>;
}

export interface PluginInstallationView {
  readonly id: string;
  readonly packageId: string;
  readonly controlVersion: number;
  readonly desiredState: string;
  readonly observedState: string;
  readonly revokedAt: string | null;
}

export interface PluginPackageView {
  readonly id: string;
  readonly packageKey: string;
  readonly version: string;
  readonly digest: string;
  readonly status: string;
}

export interface PluginAuthority {
  listInstallations(tenantId: string): Promise<PluginInstallationView[]>;
  listPackages(tenantId: string): Promise<PluginPackageView[]>;
  /** Host-owned provider facts (approval, exact source revision and live ownership). */
  validateTool?(principal: ExecutionPrincipal, tool: BoundTool): Promise<boolean>;
}

export interface ExecutionBindingAuthorityDeps {
  readonly sessionGuidanceVersion?: ExecutionBinding['sessionGuidanceVersion'];
  readonly sessionContinuityVersion?: ExecutionBinding['sessionContinuityVersion'];
  /** Adapter over the original installation/resource owners. It adds references
   * to this binding, never a parallel execution or permission authority. */
  readonly applicationSources?: {
    resolve(
      principal: ExecutionPrincipal,
      tool: BoundTool
    ): Promise<readonly BoundApplicationSource[] | null | undefined>;
    revalidate(principal: ExecutionPrincipal, tool: BoundTool): Promise<void>;
    withCommitGuard<T>(
      principal: ExecutionPrincipal,
      tools: readonly BoundTool[],
      task: () => Promise<T>,
      options?: { newAdmission: boolean }
    ): Promise<T>;
  };
  /** Installation owners seal and consume the original contribution; this authority owns no plugin resources. */
  readonly components?: {
    /** Immutable installation metadata, without asset or invocation permission checks.
     * Hosts may reuse it only while the original installation revision is unchanged. */
    context?(
      principal: ExecutionPrincipal,
      tools: readonly BoundTool[]
    ): Promise<ReadonlyMap<string, BoundTool['component'] | null>>;
    resolve(principal: ExecutionPrincipal, tool: BoundTool): Promise<BoundTool['component'] | null>;
    /** Same live checks as resolve, in tool order, for a single admission. */
    resolveAll?(
      principal: ExecutionPrincipal,
      tools: readonly BoundTool[]
    ): Promise<readonly (BoundTool['component'] | null)[]>;
    revalidate(principal: ExecutionPrincipal, tool: BoundTool): Promise<void>;
    withCommitGuard<T>(
      principal: ExecutionPrincipal,
      tools: readonly BoundTool[],
      task: () => Promise<T>
    ): Promise<T>;
  };
  /** Only the trusted local composition opts into model-free external delegation. */
  readonly directExternalDelegation?: boolean;
  /** Account liveness; null = identity unavailable, every run refuses. */
  readonly account: AccountAuthority | null;
  /**
   * Service-account authorization; null = no service profile
   * is wired and every service-kind subject is refused.
   */
  readonly services: ServiceAccountLivenessAuthority | null;
  /** Installed-agent release pins; null = no agent runs. */
  readonly agents: AgentPinAuthority | null;
  readonly agentDebug?: AgentDebugAuthority;
  /**
   * REQUIRED: null refuses every submission. An authenticated
   * deployment without a model authority must never fall back to the echo
   * dev stand-in.
   */
  readonly model: ModelAuthority | null;
  /** Skill revision reads; null = pinned-skill runs refuse. */
  readonly skills: SkillAuthority | null;
  /**
   * Whether a skill manifest pluginKeys entry is enabled in this host.
   * Required for any skill that declares pluginKeys; absent refuses those seals.
   */
  readonly pluginEnabled?: (pluginKey: string) => Promise<boolean>;
  /**
   * Optional skill-use recorder (hub use facts). Absent = no telemetry; the
   * authority never depends on it for admission decisions.
   */
  readonly skillUses?: SkillUseRecorder | null;
  /** Plugin installation reads; null = plugin-backed runs refuse. */
  readonly plugins: PluginAuthority | null;
  /** Server-owned native selection resolver; no wire-supplied binding facts are trusted. */
  readonly sessionPlugins?: (
    principal: ExecutionPrincipal,
    selections: readonly import('@keeco/contracts').SessionPluginSelection[]
  ) => Promise<readonly BoundTool[]>;
  /** Resolves real Cordis entries, including plugins without tools. */
  readonly sessionComposition?: (
    principal: ExecutionPrincipal,
    selections: readonly import('@keeco/contracts').SessionPluginSelection[]
  ) => Promise<{
    tools: readonly BoundTool[];
    composition: NonNullable<ExecutionBinding['pluginComposition']>;
  }>;
  /** Versioned optional-plugin metadata. It never substitutes for sessionComposition at use. */
  readonly sessionPluginContext?: ExecutionBindingAuthorityDeps['sessionComposition'];
  /**
   * T6: server-owned connector authorization resolver (structural — the
   * composition adapts the credential seam's ConnectionsService
   * without a package dependency). Turns the submitter's selected external-
   * account authorizations into sealed connector tool pins: references and
   * consent bounds only, credentials never leave the seam. Absent = connector
   * selections refuse with missing_service, never silently drop.
   */
  readonly sessionConnectors?: (
    principal: ExecutionPrincipal,
    selections: readonly import('@keeco/contracts').SessionConnectorSelection[]
  ) => Promise<readonly BoundTool[]>;
  /**
   * 2026-10-30 设计 §7.1.6/§7.4.1：新模型连接器工具面。自由运行的代次
   * 直接封存注册表里满足宿主要求的全部连接器操作（未绑定引脚——连接
   * 在派发时解析）；用户已显式选择的绑定引脚优先，不重复封存。
   * 缺席时不封存任何未绑定引脚（面收窄，不报错）。
   */
  readonly connectionTools?: (principal: ExecutionPrincipal) => Promise<readonly BoundTool[]>;
  /**
   * T5: facts of the composed sandbox execution lane (structural — the
   * execution plane's SandboxLaneResolver satisfies this without a package
   * dependency). Used ONLY to default a sandbox-pinned debug run's tool
   * surface when the submission carries no tool selection (the unified-session
   * debug surface has no tools channel): the lane's registered capabilities
   * become the sealed tools. An explicit tool list always wins; an explicit
   * empty array stays empty (a deliberate no-tools run).
   */
  readonly sandbox?:
    | (() => {
        readonly id: string;
        readonly osIsolation: boolean;
        readonly capabilityIds?: readonly string[];
      } | null)
    | null;

  /** The SAME target instances the dispatcher executes on. */
  readonly targets: readonly ExecutionTarget[];
  /**
   * B03: publication identity of the harness generation backing an
   * installation, read from the instance associations when the composition
   * provides the mapping; absent = the publication fact is not sealed
   * (historical shape), never guessed.
   */
  readonly pluginPublicationOf?: (installationId: string) => Promise<string | undefined>;
  readonly scope: RunScope;
}

// ---------------------------------------------------------------------------
// Refusal plumbing
// ---------------------------------------------------------------------------

interface Refusal<R extends SubmissionRefusal | DispatchRefusal> {
  readonly ok: false;
  readonly reason: R;
  readonly message: string;
}

type FactRefusal = Refusal<SubmissionRefusal>;
type FactOutcome = { readonly ok: true } | FactRefusal;

// ---------------------------------------------------------------------------
// The authority
// ---------------------------------------------------------------------------

export class ExecutionBindingAuthority implements SubmissionResolver, DispatchRevalidator {
  constructor(private readonly deps: ExecutionBindingAuthorityDeps) {}

  async resolveForSubmission(input: {
    readonly includeConnectionTools?: boolean;
    readonly onDemandPluginContext?: boolean;
    readonly preferLowEffort?: boolean;
    readonly plugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
    readonly automaticPlugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
    readonly connectors?: readonly import('@keeco/contracts').SessionConnectorSelection[];
    readonly catalogConsultation?: true;
    readonly skills?: readonly {
      skillId: string;
      revisionId: string;
      storeInstallationId?: string | undefined;
      storeInstallationRevisionId?: string | undefined;
    }[];
    readonly submission: RunSubmit;
    readonly principal: ExecutionPrincipal | null;
    readonly scope: RunScope;
    readonly agent: AgentSubmissionReference | null;
    readonly agentDebug?: import('./binding.js').BoundAgentDebug;
    readonly existing: ExecutionBinding | null;
    readonly model?: ModelSubmissionReference;
  }): Promise<SubmissionResolution> {
    const { submission, principal, scope, agent, existing } = input;
    const requestedOnDemandPluginContext =
      input.onDemandPluginContext === true &&
      !!this.deps.components?.context &&
      !input.agentDebug &&
      !input.plugins?.length &&
      !input.skills?.length &&
      !input.connectors?.length &&
      principal?.subject.kind === 'user' &&
      !principal.delegatedBy;
    let requestedParameters:
      import('@keeco/model-adapters/providers/parameters').ModelParameterSelections | undefined;
    try {
      requestedParameters = requestedModelParameters(submission);
    } catch {
      return refuse('model_parameters_invalid', '模型执行偏好无效。');
    }
    const selected =
      input.model ??
      (submission.modelPreference ? { identifier: submission.modelPreference } : null);
    if (
      input.model &&
      submission.modelPreference &&
      input.model.identifier !== submission.modelPreference
    )
      return refuse('model_route_drift', '模型选择与服务端持有的选择不一致。');
    if (!principal)
      return refuse(
        'principal_missing',
        '运行只能在服务端派生（server-derived principal）的主体下执行。'
      );
    if (principal.tenantId !== scope.tenantId || principal.workspaceId !== scope.workspaceId)
      return refuse('principal_missing', '已认证主体不属于本次运行的 scope。');
    // Inheritance (retry / waiting_input resume / recovery / branch rebuild):
    // REVALIDATE the sealed binding and cross-check the continuation's
    // principal/agent against the sealed ones — never re-resolve,
    // and never let a different principal or agent adopt an accepted request.
    if (existing) {
      if (stableJSON(existing.agentDebug ?? null) !== stableJSON(input.agentDebug ?? null))
        return refuse('agent_pin_drift', '调试绑定与已发布执行的绑定不能互换。');
      const inheritance = this.inheritanceRefusal(existing, principal, scope, agent);
      if (inheritance) return inheritance;
      if (selected && !matchesModelSelection(existing.model, selected))
        return refuse('model_route_drift', '续跑不能更改已接受的模型。');
      for (const selection of input.skills ?? []) {
        const pinned = existing.skills.find((skill) => skill.skillId === selection.skillId);
        if (
          !pinned ||
          (selection.storeInstallationId !== undefined
            ? selection.storeInstallationId !== pinned.storeInstallation?.installationId
            : pinned.revisionId !== selection.revisionId)
        )
          return refuse('skill_selection_unauthorized', '续跑不能扩大或更改已封存的技能。');
      }
      for (const selection of input.connectors ?? []) {
        const matches = selection.operations.every((operation) => {
          const tool = existing.tools.find(
            (candidate) =>
              candidate.capability === `connector.${selection.connectorId}.${operation}`
          );
          const pin = tool?.connector;
          return (
            !!tool &&
            pin?.connectorId === selection.connectorId &&
            pin.connectionId === selection.connectionId &&
            pin.storeBinding?.installationId === selection.storeInstallationId &&
            pin.grantedOperations.includes(operation) &&
            tool.operations.includes(operation)
          );
        });
        if (!matches)
          return refuse('connector_unauthorized', '续跑不能扩大或更改已封存的外部应用选择。');
      }
      if (
        requestedParameters &&
        Object.entries(requestedParameters).some(
          ([key, value]) => existing.model?.parameters?.[key] !== value
        )
      )
        return refuse('model_parameters_invalid', '续跑不能更改已接受的参数。');
      if (submission.modelParameterProfileRevision !== undefined) {
        const refreshed = await this.modelFact(
          principal,
          existing.model?.identifier ?? null,
          existing.model?.modelCatalogId,
          requestedParameters,
          submission.modelParameterProfileRevision
        );
        if (!refreshed.ok) return refreshed;
      }
      const verified = await this.verifyBindingFacts(existing, null);
      if (!verified.ok) return verified;
      if (stableJSON(existing.principal) === stableJSON(principal))
        return { ok: true, binding: existing };
      // A question answer resumes the same user's authority through the
      // automation lane. Preserve every resource pin, but seal that run's
      // actual provenance instead of pairing an automation input with an
      // http-session binding. Never repair a corrupt binding or discard
      // authentication/delegation fields to make identities compare equal.
      const lanes = ['http-session', 'ws-session', 'automation'];
      const localContinuation =
        ['trusted-local', 'automation'].includes(existing.principal.source) &&
        ['trusted-local', 'automation'].includes(principal.source) &&
        sameLocalOwnerExecutionAuthority(
          existing.principal.localOwnerAuthentication,
          principal.localOwnerAuthentication
        );
      if (
        principal.subject.kind !== 'user' ||
        (!lanes.includes(principal.source) && !localContinuation) ||
        (!lanes.includes(existing.principal.source) && !localContinuation) ||
        stableJSON({
          ...existing.principal,
          source: principal.source,
          ...(localContinuation
            ? { localOwnerAuthentication: principal.localOwnerAuthentication }
            : {})
        }) !== stableJSON(principal)
      )
        return refuse('principal_missing', '续跑更改了其封存的认证。');
      const continued = buildExecutionBinding({
        ...existing,
        principal,
        bindingId: newEntityId(),
        createdAt: new Date().toISOString()
      });
      const continuedFacts = await this.verifyBindingFacts(continued, null);
      return continuedFacts.ok ? { ok: true, binding: continued } : continuedFacts;
    }

    if (!this.deps.model)
      return refuse(
        'missing_service',
        '模型授权服务不可用（model authority unavailable）；已认证的运行将被拒绝，不会在未绑定模型的情况下执行。'
      );

    const account = await this.accountRefusal(principal);
    if (account) return account;

    if (input.agentDebug) {
      if (
        agent ||
        input.connectors?.length ||
        input.skills?.length ||
        selected ||
        Object.keys(requestedParameters ?? {}).length
      )
        return refuse('agent_pin_drift', '调试快照独占其执行配置。');
      if (!this.deps.agentDebug) return refuse('missing_service', 'Agent 调试授权服务暂不可用。');
      try {
        const view = await this.deps.agentDebug.resolve(principal, input.agentDebug);
        const graph = await this.graphFact(view, principal);
        if (!graph.ok) return graph;
        const skills = await this.releaseSkills(
          view.spec.dependencyRequirements.filter((d) => d.kind === 'skill'),
          view.configuration,
          principal
        );
        if (!skills.ok) return skills;
        // T2: debug plugin bindings seal through the SAME release tool path —
        // the snapshot's sealed capability evidence is the configuration
        // contract, so installation liveness and operation grants are checked
        // exactly like an installed release. The snapshot authority rejects
        // unsupported bindings; nothing is silently omitted here.
        const tools = await this.releaseTools(
          view.spec,
          view.spec.dependencyRequirements.filter((d) => d.kind === 'plugin'),
          view.configuration,
          principal,
          view.graph!.runtimeRequirements
        );
        if (!tools.ok) return tools;
        const connectors = await this.agentConnectorTools(view.spec, principal);
        if (!connectors.ok) return connectors;
        const research = this.toolFacts(
          [
            ...researchCapabilities(view.spec.research),
            ...(view.spec.authoringExecution?.tools ?? []).filter((id) => !id.startsWith('plugin.'))
          ],
          view.graph!.runtimeRequirements
        );
        if (!research.ok) return research;
        // T4: the snapshot's sealed workflow pin becomes the invocable
        // workflow.task tool (§6.3 “Agent 可调用的具名任务”). Fail closed when
        // no admissible target declares the capability — the binding is
        // honored or the run refuses, never silently narrowed.
        const workflowTool = this.releaseWorkflowTool(
          view.configuration,
          view.graph!.runtimeRequirements
        );
        if (!workflowTool.ok) return workflowTool;
        // T5: a sandbox-pinned debug run executes its tool calls on the sandbox
        // lane itself, so the submission's tool list is sealed through the
        // SAME fact path — an admissible target under the pinned requirements
        // (the composed sandbox lane) or an honest refusal. The sealed facts
        // become the model's tool surface and dispatch's sealed-operation
        // contract; without them a sandbox debug run could offer tools it can
        // never dispatch. A submission with NO tool list (the unified-session
        // debug surface) defaults to the lane's registered capabilities — the
        // operator composed them for exactly these runs, and the pin already
        // confines dispatch to the lane, so no other id could seal anyway.
        // Non-sandbox debug runs keep their snapshot-exclusive configuration
        // (submission tools stay ignored, as before).
        const sandboxTools =
          view.graph!.runtimeRequirements.deploymentTarget === 'sandbox'
            ? this.toolFacts(
                submission.tools ?? this.deps.sandbox?.()?.capabilityIds ?? [],
                view.graph!.runtimeRequirements
              )
            : { ok: true as const, tools: [] as BoundTool[] };
        if (!sandboxTools.ok) return sandboxTools;
        const sessionTools = await this.sessionToolFacts(
          principal,
          [...(view.spec.authoringExecution?.plugins ?? []), ...(input.plugins ?? [])],
          [
            ...tools.tools,
            ...connectors.tools,
            ...research.tools,
            ...sandboxTools.tools,
            ...(workflowTool.tool ? [workflowTool.tool] : [])
          ]
        );
        if (!sessionTools.ok) return sessionTools;
        let boundTools = await this.bindApplicationSources(principal, sessionTools.tools);
        boundTools = await this.restrictSkillTools(principal, skills.skills, boundTools);
        if (
          view.spec.authoringExecution?.tools.some(
            (id) => !boundTools.some((tool) => tool.capability === id)
          )
        )
          return refuse('plugin_operation_revoked', '所需的创作工具暂不可用。');
        return {
          ok: true,
          binding: buildExecutionBinding({
            principal,
            agent: null,
            agentDebug: input.agentDebug,
            model: null,
            graph: graph.graph,
            tools: boundTools,
            ...(sessionTools.composition ? { pluginComposition: sessionTools.composition } : {}),
            skills: skills.skills,
            budget: runBudgetSchema.parse({ ...DEFAULT_RUN_BUDGET, ...(submission.budget ?? {}) }),
            targetRequirements: view.graph!.runtimeRequirements,
            compilerVersion: BINDING_COMPILER_VERSION
          })
        };
      } catch {
        return refuse(
          'graph_semantics_unsupported',
          '调试快照不可用、权限已变更，或配置包含当前运行器不支持的能力。'
        );
      }
    }

    let boundAgent: BoundAgent | null = null;
    let sessionCapabilities = !agent;
    let targetRequirements: TargetRequirements = {
      networkPolicy: null,
      deploymentTarget: null,
      sandboxProvider: null
    };
    let releaseModel: ReleaseConfigurationView['models'][number] | null = null;
    let graphRelease: InstalledReleaseView | null = null;
    let releaseSkills: BoundSkill[] = [];
    let releaseTools: BoundTool[] = [];
    let releasePlugins: readonly SessionPluginSelection[] = [];
    let requiredAuthoringTools: readonly string[] = [];
    if (agent) {
      const release = await this.resolveRelease(scope, agent, principal);
      if (!release.ok) return release;
      const drift = this.expectedAgentRefusal(release.agent, agent);
      if (drift) return drift;
      if (agent.sessionCapabilities && !release.sessionCapabilities)
        return refuse('agent_pin_drift', '已发布的 Agent 不继承会话能力。');
      sessionCapabilities = agent.sessionCapabilities === true;
      boundAgent = sessionCapabilities
        ? { ...release.agent, capabilityPolicy: 'session' }
        : release.agent;
      if (!sessionCapabilities) targetRequirements = release.requirements;
      releaseModel = release.model;
      graphRelease = release.graphRelease;
      releaseSkills = release.skills;
      releaseTools = release.tools;
      releasePlugins = release.graphRelease?.spec.authoringExecution?.plugins ?? [];
      requiredAuthoringTools = release.graphRelease?.spec.authoringExecution?.tools ?? [];
    }

    // Installed-agent publications own their skill pins; a submission may
    // never add its own on top (mirrors the plugin-selection refusal).
    const onDemandPluginContext = sessionCapabilities && requestedOnDemandPluginContext;
    if (!sessionCapabilities && input.skills?.length)
      return refuse(
        'skill_selection_unauthorized',
        '已安装的 Agent 发布版本控制其自身技能，请求不能追加技能固定项。'
      );

    // T6: connector authorizations are a free-run consent surface — an
    // installed agent publication owns its configuration, and a request may
    // not bolt an external account onto it (same shape as the skill refusal).
    if (!sessionCapabilities && input.connectors?.length)
      return refuse(
        'connector_unauthorized',
        '已安装的 Agent 发布版本控制其自身配置，请求不能追加连接器授权。'
      );

    // E01 round-5: the SEALED tool facts are the run's entire tool surface —
    // for installed-agent runs exactly what the published configuration
    // authorizes (a request `tools` entry may only name a subset, never widen
    // it); for free runs exactly the wire-declared capabilities.
    let sealedTools = releaseTools;
    if (!sessionCapabilities) {
      const widened = (submission.tools ?? []).filter(
        (capability) => !releaseTools.some((tool) => tool.capability === capability)
      );
      if (widened.length > 0)
        return refuse(
          'unknown_capability',
          `请求的工具 ${widened.join(', ')} 不在已安装发布版本的授权配置中，已拒绝而不是扩大已发布的工具范围。`
        );
      if (submission.tools !== undefined) {
        const requested = new Set(submission.tools);
        sealedTools = releaseTools.filter((tool) => requested.has(tool.capability));
      }
    } else {
      const tools = this.toolFacts(submission.tools ?? [], targetRequirements);
      if (!tools.ok) return tools;
      sealedTools = tools.tools;
      // T6: selected external-account authorizations become sealed connector
      // tool pins. The resolver re-validates every authorization live (owner or
      // organization visibility, active, granted operations) — a revoked,
      // expired or cross-account selection refuses here, at admission, with
      // the same name dispatch later re-checks.
      if (input.connectors?.length) {
        if (!this.deps.sessionConnectors)
          return refuse('missing_service', '原生会话连接器解析器暂不可用。');
        try {
          const connectorTools = await this.deps.sessionConnectors(principal, input.connectors);
          if (new Set(connectorTools.map((t) => t.capability)).size !== connectorTools.length)
            return refuse('unknown_capability', '连接器选择重复。');
          sealedTools = [...sealedTools, ...connectorTools];
        } catch {
          return refuse(
            'connector_unauthorized',
            '所选连接器授权未知、已撤销、已过期，或不包含所请求的操作。'
          );
        }
      }
      // §7.4.1：新模型连接器工具面（未绑定引脚）。已选择的绑定引脚优先。
      if (this.deps.connectionTools && input.includeConnectionTools !== false) {
        const unbound = await this.deps.connectionTools(principal).catch(() => []);
        const sealed = new Set(sealedTools.map((tool) => tool.capability));
        sealedTools = [...sealedTools, ...unbound.filter((tool) => !sealed.has(tool.capability))];
      }
    }

    const explicitPlugins = [...releasePlugins, ...(input.plugins ?? [])];
    const sessionTools =
      sessionCapabilities &&
      principal.subject.kind === 'user' &&
      !principal.delegatedBy &&
      !explicitPlugins.length &&
      !input.skills?.length &&
      !input.connectors?.length &&
      input.automaticPlugins?.length
        ? await this.automaticSessionToolFacts(
            principal,
            input.automaticPlugins,
            sealedTools,
            onDemandPluginContext
          )
        : await this.sessionToolFacts(principal, explicitPlugins, sealedTools);
    if (!sessionTools.ok) return sessionTools;
    try {
      sealedTools = await this.bindApplicationSources(
        principal,
        sessionTools.tools,
        onDemandPluginContext
      );
    } catch {
      return refuse('missing_service', '应用源准入校验失败。');
    }
    if (requiredAuthoringTools.some((id) => !sealedTools.some((tool) => tool.capability === id)))
      return refuse('plugin_operation_revoked', '所需的创作工具暂不可用。');

    if (releaseSkills.length)
      sealedTools = await this.restrictSkillTools(principal, releaseSkills, sealedTools);

    if (graphRelease) {
      if (
        selected ||
        Object.keys(requestedParameters ?? {}).length ||
        submission.modelParameterProfileRevision
      )
        return refuse(
          'model_not_authorized',
          'Graph 模型选择由节点依赖固定，不能应用全局模型覆盖。'
        );
      const graph = await this.graphFact(graphRelease, principal);
      if (!graph.ok) return graph;
      try {
        return {
          ok: true,
          binding: buildExecutionBinding({
            principal,
            agent: boundAgent,
            model: null,
            graph: graph.graph,
            tools: sealedTools,

            ...(sessionTools.composition ? { pluginComposition: sessionTools.composition } : {}),
            skills: releaseSkills,
            budget: runBudgetSchema.parse({ ...DEFAULT_RUN_BUDGET, ...(submission.budget ?? {}) }),
            targetRequirements,
            compilerVersion: BINDING_COMPILER_VERSION
          })
        };
      } catch {
        return refuse('missing_service', 'Graph 执行绑定构造失败。');
      }
    }

    if (
      this.deps.directExternalDelegation &&
      !agent &&
      !input.agentDebug &&
      !selected &&
      !Object.keys(requestedParameters ?? {}).length &&
      !input.plugins?.length &&
      !input.connectors?.length &&
      !input.skills?.length &&
      principal.subject.kind === 'user' &&
      sealedTools.length === 1 &&
      /^external\.(registered|codex|claude-code|opencode|zcode|workbuddy|deepseek-harness|openclaw|hermes-agent|cursor)\.run$/.test(
        sealedTools[0]!.capability
      )
    ) {
      return {
        ok: true,
        binding: buildExecutionBinding({
          principal,
          agent: null,
          model: null,
          tools: sealedTools,

          skills: [],
          ...(sessionTools.composition ? { pluginComposition: sessionTools.composition } : {}),
          budget: runBudgetSchema.parse({ ...DEFAULT_RUN_BUDGET, ...(submission.budget ?? {}) }),
          targetRequirements,
          compilerVersion: BINDING_COMPILER_VERSION
        })
      };
    }

    if (
      releaseModel &&
      selected &&
      selected.identifier !== releaseModel.modelId &&
      selected.identifier !== releaseModel.modelCatalogId
    )
      return refuse('model_not_authorized', '模型选择超出了已安装发布版本的范围。');
    const model = await this.modelFact(
      principal,
      releaseModel?.modelId ?? selected?.identifier ?? null,
      releaseModel?.modelCatalogId ?? selected?.expected?.modelCatalogId,
      selected?.parameters ?? requestedParameters,
      selected?.parameterProfileRevision ?? submission.modelParameterProfileRevision,
      releaseModel?.routing?.protocol ?? releaseModel?.routeProtocol,
      sessionCapabilities &&
        this.deps.sessionGuidanceVersion !== undefined &&
        !input.model &&
        !releaseModel &&
        !input.agentDebug
        ? input.preferLowEffort && !agent
          ? 'brief'
          : 'session'
        : undefined
    );
    if (!model.ok) return model;
    if (
      submission.modelParameterProfileRevision !== undefined &&
      submission.modelParameterProfileRevision !== model.model.parameterProfileRevision
    )
      return refuse('model_parameter_profile_drift', '参数版本与服务端持有的选择不一致。');
    if (
      requestedParameters &&
      Object.entries(requestedParameters).some(
        ([key, value]) => model.model.parameters?.[key] !== value
      )
    )
      return refuse('model_parameters_invalid', '参数与服务端持有的选择不一致。');
    if (selected && !matchesModelSelection(model.model, selected))
      return refuse('model_route_drift', '模型已不再匹配已审核的选择。');
    if (
      releaseModel &&
      modelDispatchDigest(model.model) !==
        modelDispatchDigest({ ...releaseModel, identifier: releaseModel.modelId })
    ) {
      return refuse('model_route_drift', '模型标识已不再匹配已发布配置。');
    }

    try {
      // Session input skill selection: free runs seal exactly the explicitly
      // selected (and just-verified) revisions or current installed selections;
      // installed-agent runs already
      // refused the combination above — the publication owns their skills.
      let sealedSkills = releaseSkills;
      if (sessionCapabilities && input.skills?.length) {
        const selected = await this.selectedSkills(
          input.skills,
          principal,
          input.catalogConsultation ? 'catalog' : 'user'
        );
        if (!selected.ok) return selected;
        sealedSkills = selected.skills;
      }
      if (sealedSkills !== releaseSkills)
        sealedTools = await this.restrictSkillTools(principal, sealedSkills, sealedTools);
      const binding = buildExecutionBinding({
        principal,
        agent: boundAgent,
        model: model.model,
        tools: sealedTools,
        ...(sessionCapabilities && this.deps.sessionGuidanceVersion !== undefined
          ? { sessionGuidanceVersion: this.deps.sessionGuidanceVersion }
          : {}),
        ...(sessionCapabilities && this.deps.sessionContinuityVersion !== undefined
          ? { sessionContinuityVersion: this.deps.sessionContinuityVersion }
          : {}),
        ...(onDemandPluginContext ? { onDemandPluginContext: true as const } : {}),

        ...(sessionTools.composition ? { pluginComposition: sessionTools.composition } : {}),
        skills: sealedSkills,
        // Same merge the run ledger will enforce (DEFAULT_RUN_BUDGET is the
        // shared constant) so the sealed budget equals the accepted budget.
        budget: runBudgetSchema.parse({
          ...DEFAULT_RUN_BUDGET,
          ...(submission.budget ?? {})
        }),
        targetRequirements,
        compilerVersion: BINDING_COMPILER_VERSION
      });
      return { ok: true, binding };
    } catch (error) {
      return refuse(
        'missing_service',
        `binding construction failed; run refused (${
          error instanceof Error ? error.message : 'invalid facts'
        })`
      );
    }
  }

  async withBindingCommitGuard<T>(
    binding: ExecutionBinding,
    task: () => Promise<T>,
    options?: { newAdmission: boolean; capabilityId?: string }
  ): Promise<T> {
    if (!isBindingIntact(binding)) throw new Error('binding_digest_drift');
    if (binding.applicationInstructions?.length || binding.tools.some((tool) => tool.application))
      throw new Error('retired_application_binding');
    const sealed = structuredClone(binding);
    const facts = stableJSON(sealed);
    const admission = options ? { ...options } : undefined;
    if (
      admission?.capabilityId &&
      sealed.tools.some(
        (tool) => tool.capability === admission.capabilityId && tool.automaticSessionPlugin
      )
    ) {
      const refusal = await this.pluginsRefusal(sealed, null, undefined, admission.capabilityId);
      if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.reason });
    }
    const tools = sealed.tools.filter(
      (tool) =>
        (!sealed.onDemandPluginContext || tool.capability === admission?.capabilityId) &&
        tool.applicationSources !== undefined &&
        (admission?.capabilityId === undefined || tool.capability === admission.capabilityId)
    );
    const sourceFacts = stableJSON(tools);
    const admissionFacts = stableJSON(admission);
    const verify = () => {
      if (
        stableJSON(binding) !== facts ||
        stableJSON(sealed) !== facts ||
        stableJSON(tools) !== sourceFacts ||
        stableJSON(componentTools) !== componentFacts ||
        stableJSON(options) !== admissionFacts ||
        stableJSON(admission) !== admissionFacts
      )
        throw new Error('binding_digest_drift');
    };
    const guardedTask = async () => {
      verify();
      const result = await task();
      verify();
      return result;
    };
    const componentTools = sealed.tools.filter(
      (tool) =>
        (!sealed.onDemandPluginContext || tool.capability === admission?.capabilityId) &&
        tool.component &&
        (admission?.capabilityId === undefined || tool.capability === admission.capabilityId)
    );
    const componentFacts = stableJSON(componentTools);
    const consumeComponents = () => {
      if (!componentTools.length) return guardedTask();
      if (!this.deps.components) throw new Error('plugin_component_owner_unavailable');
      return this.deps.components.withCommitGuard(sealed.principal, componentTools, guardedTask);
    };
    const consume = () => {
      verify();
      if (!sealed.agent?.storeInstallation) return consumeComponents();
      if (!this.deps.agents?.withBindingCommitGuard)
        throw new Error('installed_agent_commit_guard_unavailable');
      return this.deps.agents.withBindingCommitGuard(
        sealed.principal,
        sealed.agent,
        consumeComponents,
        admission
      );
    };
    if (tools.length && !this.deps.applicationSources)
      throw new Error('application_source_commit_guard_unavailable');
    const result = tools.length
      ? await this.deps.applicationSources!.withCommitGuard(
          sealed.principal,
          tools,
          consume,
          admission
        )
      : await consume();
    verify();
    return result;
  }

  private async bindApplicationSources(
    principal: ExecutionPrincipal,
    tools: readonly BoundTool[],
    onDemand = false
  ): Promise<BoundTool[]> {
    const result: BoundTool[] = [];
    const context = onDemand ? await this.deps.components?.context?.(principal, tools) : undefined;
    // Optional tools can fail individually. Keep those resolutions independent.
    const components = this.deps.components;
    const resolved =
      !context &&
      components?.resolveAll &&
      tools.length > 1 &&
      !tools.some((tool) => tool.automaticSessionPlugin)
        ? await components.resolveAll(structuredClone(principal), structuredClone(tools))
        : undefined;
    if (resolved && resolved.length !== tools.length)
      throw new Error('plugin_component_unavailable');
    for (const [index, original] of tools.entries()) {
      let tool = original;
      try {
        const component = context
          ? context.get(tool.capability)
          : resolved
            ? resolved[index]
            : await components?.resolve(structuredClone(principal), structuredClone(tool));
        if (component === null) continue;
        if (component) tool = { ...tool, component: structuredClone(component) };
        else if (tool.component) throw new Error('plugin_component_owner_unavailable');
        if (tool.application) throw new Error('retired_application_binding');
        const sources = await this.deps.applicationSources?.resolve(
          structuredClone(principal),
          structuredClone(tool)
        );
        // A missing installation omits this optional contribution from a new Run.
        if (sources === null) continue;
        if (sources === undefined) {
          if (tool.applicationSources !== undefined)
            throw new Error('application_source_owner_unavailable');
          result.push(tool);
        } else {
          assertBoundApplicationSources(sources);
          result.push({ ...tool, applicationSources: structuredClone(sources) });
        }
      } catch (error) {
        if (!tool.automaticSessionPlugin) throw error;
      }
    }
    return result;
  }

  async revalidateForDispatch(claim: DispatchClaim): Promise<DispatchRevalidation> {
    const binding = claim.run.binding;
    if (!binding) return refuse('missing_binding', '被领取的运行没有执行绑定，已拒绝派发。');
    try {
      modelForBoundCall(binding, claim.call, claim.command.capabilityId, claim.run.id);
    } catch {
      return refuse('binding_digest_drift', 'Graph 调用与封存的模型节点不匹配。');
    }
    return this.verifyBindingFacts(binding, claim.command.capabilityId);
  }

  // -- inheritance ---------------------------------------------------------

  /**
   * A sealed binding may only be inherited by ITS OWN principal, scope and
   * agent pin. The inputs are server-derived, but the authorization boundary
   * still proves it: a continuation under a different principal, scope or
   * agent is drift, not a legitimate retry.
   */
  private inheritanceRefusal(
    binding: ExecutionBinding,
    principal: ExecutionPrincipal,
    scope: RunScope,
    agent: AgentSubmissionReference | null
  ): FactRefusal | null {
    if (
      binding.principal.tenantId !== principal.tenantId ||
      binding.principal.workspaceId !== principal.workspaceId ||
      binding.principal.subject.kind !== principal.subject.kind ||
      binding.principal.subject.id !== principal.subject.id
    )
      return refuse(
        'principal_missing',
        '该封存绑定属于其他主体（different principal），已拒绝跨主体继续执行。'
      );
    if (
      binding.principal.tenantId !== scope.tenantId ||
      binding.principal.workspaceId !== scope.workspaceId
    )
      return refuse(
        'principal_missing',
        '该封存绑定不属于当前运行 scope，已拒绝跨 scope 继续执行。'
      );
    const sealed = binding.agent;
    if (agent) {
      const drift = this.expectedAgentRefusal(sealed, agent);
      if (drift) return drift;
      if (
        !sealed ||
        sealed.agentId !== agent.agentId ||
        sealed.installationId !== agent.installationId
      )
        return refuse(
          'agent_pin_drift',
          '续跑的 Agent 固定项与封存绑定不匹配，已拒绝而不是重新绑定。'
        );
    } else if (sealed) return refuse('agent_pin_drift', '封存绑定固定了 Agent，但续跑未声明。');
    return null;
  }

  private expectedAgentRefusal(
    agent: BoundAgent | null,
    selected: AgentSubmissionReference
  ): FactRefusal | null {
    const expected = selected.expected;
    if (!expected) return null;
    if (!matchesAgentSelection(agent, selected))
      return refuse('agent_pin_drift', '选择后发布版本已变化，请确认新计划而不是替换其执行配置。');
    return null;
  }

  // -- shared fact core ----------------------------------------------------

  /**
   * Both gates share this core: closure integrity, account status, declared
   * capability membership, agent pin liveness, model route semantics, skill
   * revisions, plugin installations — first refusal wins and every refusal
   * means zero external calls.
   */
  private async verifyBindingFacts(
    binding: ExecutionBinding,
    capabilityId: string | null
  ): Promise<FactOutcome> {
    if (!isBindingIntact(binding))
      return refuse(
        'binding_digest_drift',
        '已存储的绑定未通过闭包摘要校验，已拒绝而不是重新解析。'
      );
    if (binding.applicationInstructions?.length || binding.tools.some((tool) => tool.application))
      return refuse('unknown_capability', '该任务使用了已下线的应用。新任务请选择已安装的插件。');
    const account = await this.accountRefusal(binding.principal);
    if (account) return account;
    try {
      for (const tool of binding.tools) {
        if (
          tool.capability === capabilityId &&
          this.deps.account?.toolAvailable &&
          !(await this.deps.account.toolAvailable(binding.principal, tool))
        )
          return refuse('plugin_operation_revoked', '该资源已不再对当前账号可用。');
        if (binding.onDemandPluginContext && tool.capability !== capabilityId) continue;
        if (tool.automaticSessionPlugin && tool.capability !== capabilityId) continue;
        if (tool.component && (capabilityId === null || tool.capability === capabilityId)) {
          if (!this.deps.components) throw new Error('plugin_component_owner_unavailable');
          await this.deps.components.revalidate(
            structuredClone(binding.principal),
            structuredClone(tool)
          );
        }
        if (
          tool.applicationSources === undefined ||
          (capabilityId !== null && tool.capability !== capabilityId)
        )
          continue;
        if (!this.deps.applicationSources) throw new Error('application_source_owner_unavailable');
        await this.deps.applicationSources.revalidate(
          structuredClone(binding.principal),
          structuredClone(tool)
        );
      }
    } catch {
      return refuse('missing_service', '封存的应用源不可用或已不再授权。');
    }
    if (
      capabilityId !== null &&
      capabilityId !== MODEL_CAPABILITY_ID &&
      !binding.tools.some((tool) => tool.capability === capabilityId)
    )
      return refuse('unknown_capability', `能力 ${capabilityId} 不属于封存绑定。`);
    if (
      capabilityId &&
      capabilityId !== MODEL_CAPABILITY_ID &&
      binding.skills.length &&
      !(await this.restrictSkillTools(binding.principal, binding.skills, binding.tools)).some(
        (tool) => tool.capability === capabilityId
      )
    )
      return refuse('unknown_capability', '此外部技能不能使用所选工具。');
    let debugConfiguration: ReleaseConfigurationView | null = null;
    if (binding.agentDebug) {
      if (!this.deps.agentDebug || binding.agent)
        return refuse('agent_pin_drift', '调试授权服务缺失。');
      try {
        // T8: this gate serves ALREADY-admitted runs (inheritance, recovery,
        // dispatch claims) — the execution-lease variant drops the 24h NEW
        // admission window while keeping every revocation/seal check. The
        // submission gate below still uses the windowed resolve().
        const authority = this.deps.agentDebug;
        const view = await (
          authority.revalidateForExecution?.bind(authority) ?? authority.resolve.bind(authority)
        )(binding.principal, binding.agentDebug);
        if (view.graph?.plan.digest !== binding.graph?.planDigest)
          return refuse('binding_digest_drift', '调试快照已变化。');
        // T2: the snapshot's capability evidence is the dispatch-time grant
        // source for debug runs (resolve() just re-verified provider
        // liveness, digests and operation coverage).
        debugConfiguration = view.configuration;
      } catch {
        return refuse('agent_pin_drift', '调试快照已不再获得授权。');
      }
    }
    const agent = await this.agentPinRefusal(binding);
    if (agent.refusal) return agent.refusal;
    const model = await this.modelDriftRefusal(binding);
    if (model) return model;
    const skills = await this.skillsRefusal(binding);
    if (skills) return skills;
    const plugins = await this.pluginsRefusal(
      binding,
      agent.release,
      debugConfiguration,
      capabilityId
    );
    if (plugins) return plugins;
    return this.workflowTaskRefusal(
      binding,
      debugConfiguration ?? agent.release?.configuration ?? null
    );
  }

  /** Both published releases and draft snapshots must still authorize the
   * exact sealed workflow revision. Publication changes never replace a
   * running task's pin; revocation remains immediate. */
  private workflowTaskRefusal(
    binding: ExecutionBinding,
    debugConfiguration: ReleaseConfigurationView | null
  ): FactOutcome {
    const sealed = binding.tools.find((tool) => tool.capability === WORKFLOW_TASK_CAPABILITY_ID);
    if (!sealed) return { ok: true };
    if (!sealed.workflow)
      return refuse(
        'agent_pin_drift',
        'workflow.task 能力需要其封存的工作流固定项，运行已被拒绝。'
      );
    if (!binding.agentDebug && !binding.agent)
      return refuse('agent_pin_drift', '工作流工具需要已授权的 Agent 配置。');
    const pin = sealed.workflow;
    const match = (debugConfiguration?.workflows ?? []).some(
      (candidate) =>
        candidate.workflowId === pin.workflowId &&
        candidate.runtimeRevisionId === pin.runtimeRevisionId &&
        candidate.runtimeRevisionDigest === pin.runtimeRevisionDigest &&
        candidate.workflowPlanDigest === pin.workflowPlanDigest
    );
    if (!match)
      return refuse('release_revoked', '封存的工作流版本已不再匹配快照授权，运行已被拒绝。');
    return { ok: true };
  }

  /**
   * Disabled, deleted or unprovable accounts block submission and every call.
   *
   * E01 round-9: a machine-authorized service subject additionally
   * re-proves its CREDENTIAL (the sealed non-secret reference must still be
   * live and bound to this account) and its SCOPE CEILING (the account's
   * CURRENT five-dim arrays must still COVER the ceiling accepted at
   * submission — a later widening never expands the run, a narrowing refuses
   * every not-yet-started call). Refusals here fail the call/run only: the
   * ledger's history and already-settled side-effect facts are never erased.
   */
  private async accountRefusal(principal: ExecutionPrincipal): Promise<FactRefusal | null> {
    if (principal.subject.kind === 'service') {
      // E01 round-5: service subjects are NOT free passes. The documented
      // trusted-local profile never reaches this authority (it has no
      // resolver); anything service-kind arriving here is a protocol-external
      // service account and must be authorized by a real service-account
      // authority. None wired = explicit refusal.
      if (!this.deps.services)
        return refuse(
          'missing_service',
          '服务主体需要服务账号授权（P25b/P01c），当前未接入，已拒绝而不是把服务主体当作引导创建的用户。'
        );
      let service: AuthorityServiceAccountView | null;
      try {
        service = await this.deps.services.read({
          tenantId: principal.tenantId,
          subjectId: principal.subject.id
        });
      } catch {
        return refuse('missing_service', '服务账号授权校验失败，运行已被拒绝（fail closed）。');
      }
      if (!service || service.status !== 'active')
        return refuse('account_disabled', '该服务账号已不再可用（no longer active）。');
      const machine = principal.machine ?? null;
      if (machine === null) return null;
      // Machine-authorized: the credential must still be provable AND live.
      if (typeof this.deps.services.isCredentialActive !== 'function')
        return refuse(
          'missing_service',
          '机器授权的服务主体需要凭据存活复验，但已接入的授权服务无法探测凭据，因此拒绝而不是放行未复验的主体。'
        );
      let active: boolean;
      try {
        active = await this.deps.services.isCredentialActive({
          tenantId: principal.tenantId,
          subjectId: principal.subject.id,
          credentialRef: machine.credentialRef
        });
      } catch {
        return refuse('missing_service', '凭据存活探测失败，运行已被拒绝（fail closed）。');
      }
      if (!active)
        return refuse(
          'credential_revoked',
          `凭据 ${machine.credentialRef} 已不再授权该服务账号；新的调用已被拒绝，历史记录和已结算的影响仍保留在账本中。`
        );
      if (machine.scopeCeiling !== null) {
        const narrowed = uncoveredScopeDimensions(machine.scopeCeiling, service);
        if (narrowed.length > 0)
          return refuse(
            'account_scope_narrowed',
            `服务账号当前的 scope 已不再覆盖提交时接受的 ceiling（${narrowed.join('/')}），新的调用已被拒绝，不会在已接受授权之外执行。`
          );
      }
      return null;
    }
    if (!this.deps.account)
      return refuse('missing_service', '身份授权服务不可用，运行已被拒绝（fail closed）。');
    if (
      principal.source === 'http-device' ||
      principal.accountAuthentication?.kind === 'device-resource'
    ) {
      if (
        (principal.source !== 'http-device' &&
          !(principal.source === 'peer-device' && principal.peerAccess)) ||
        principal.accountAuthentication?.kind !== 'device-resource'
      )
        return refuse('credential_revoked', '设备资源来源无效。');
      try {
        if (!(await this.deps.account.resourceProofActive?.(principal)))
          return refuse('credential_revoked', '设备授权或资源成员关系已被撤销。');
      } catch {
        return refuse('missing_service', '设备资源授权服务暂不可用。');
      }
    }
    let account: AuthorityAccountView | null;
    try {
      account = await this.deps.account.userById(principal.subject.id);
    } catch {
      return refuse('missing_service', '身份授权校验失败，运行已被拒绝（fail closed）。');
    }
    if (!account || account.status !== 'active')
      return refuse('account_disabled', '提交该请求的账号已不再可用（no longer active）。');
    return null;
  }

  // -- release resolution (submission) ---------------------------------------

  /**
   * Fresh release resolution: the installation's releaseId pin decides which
   * release executes (never the latest live one), proven through the digest
   * chain, then the RELEASE CONFIGURATION is honored: the model
   * identifier comes from the durable configuration closure when the spec
   * declares a model dependency; skill dependencies become verified skill
   * pins; plugin bindings become plugin-backed tool facts with exactly the
   * spec's operations. Anything the config declares but the platform cannot
   * prove refuses the run — configuration is never silently ignored.
   */
  private async resolveRelease(
    scope: RunScope,
    agent: { agentId: string; installationId: string; installationRevisionId?: string },
    principal: ExecutionPrincipal
  ): Promise<
    | FactRefusal
    | {
        readonly ok: true;
        readonly agent: BoundAgent;
        readonly requirements: TargetRequirements;
        readonly sessionCapabilities: boolean;
        readonly model: ReleaseConfigurationView['models'][number] | null;
        readonly graphRelease: InstalledReleaseView | null;
        readonly skills: BoundSkill[];
        readonly tools: BoundTool[];
      }
  > {
    if (!this.deps.agents)
      return refuse('missing_service', 'Agent 授权服务不可用，已安装 Agent 的运行已被拒绝。');
    let release: InstalledReleaseView;
    try {
      release = await this.deps.agents.resolveInstalledRelease({
        tenantId: scope.tenantId,
        agentId: agent.agentId,
        installationId: agent.installationId,
        ...(agent.installationRevisionId
          ? { installationRevisionId: agent.installationRevisionId }
          : {}),
        principal
      });
    } catch (error) {
      return this.mapLifecycleRefusal(error);
    }
    const access = await this.releaseAccess(principal, agent.agentId, release);
    if (access) return access;
    if (release.installation.id !== agent.installationId)
      return refuse(
        'agent_pin_drift',
        `固定的安装 ${agent.installationId} 已不再是当前安装，已拒绝而不是执行不同的安装。`
      );

    const spec = release.spec;
    const requirements: TargetRequirements = release.graph?.runtimeRequirements ?? {
      networkPolicy: spec.executionRequirements.networkPolicy,
      deploymentTarget: spec.executionRequirements.deploymentTarget ?? null,
      sandboxProvider:
        spec.executionRequirements.sandboxProvider === ''
          ? null
          : (spec.executionRequirements.sandboxProvider ?? null)
    };
    const modelDeps = spec.dependencyRequirements.filter((dep) => dep.kind === 'model');
    const skillDeps = spec.dependencyRequirements.filter((dep) => dep.kind === 'skill');
    if (spec.dependencyRequirements.some((dep) => dep.kind === 'agent'))
      return refuse(
        'missing_service',
        'Agent 依赖（Agent dependency）的执行尚未实现，已拒绝而不是忽略声明的依赖。'
      );
    const pluginDeps = spec.dependencyRequirements.filter((dep) => dep.kind === 'plugin');

    let model: ReleaseConfigurationView['models'][number] | null = null;
    if (modelDeps.length > 0 && !release.graph) {
      const resolved = await this.releaseModelIdentifier(modelDeps, release.configuration);
      if (!resolved.ok) return resolved;
      model = resolved.model;
    }
    if (release.storeInstallation && !release.installedSkills)
      return refuse('missing_service', '已安装的 Agent 依赖图暂不可用。');
    if (
      release.installedSkills?.some(
        (pin) =>
          !release.storeInstallation ||
          pin.storeInstallation?.installationId !== release.installation.id ||
          pin.storeInstallation.installationRevisionId !==
            release.storeInstallation.installationRevisionId
      )
    )
      return refuse('agent_pin_drift', '技能组件必须属于所选 Agent 安装版本。');
    const skills = await this.releaseSkills(
      skillDeps,
      release.configuration,
      principal,
      release.installedSkills
    );
    if (!skills.ok) return skills;
    const tools = await this.releaseTools(
      spec,
      pluginDeps,
      release.configuration,
      principal,
      requirements
    );
    if (!tools.ok) return tools;
    const workflow = this.releaseWorkflowTool(release.configuration, requirements);
    if (!workflow.ok) return workflow;
    const connectors = await this.agentConnectorTools(spec, principal);
    if (!connectors.ok) return connectors;
    const research = this.toolFacts(
      [
        ...researchCapabilities(spec.research),
        ...(spec.authoringExecution?.tools ?? []).filter((id) => !id.startsWith('plugin.'))
      ],
      requirements
    );
    if (!research.ok) return research;
    const sandboxTools =
      requirements.deploymentTarget === 'sandbox'
        ? this.toolFacts(this.deps.sandbox?.()?.capabilityIds ?? [], requirements)
        : { ok: true as const, tools: [] as BoundTool[] };
    if (!sandboxTools.ok) return sandboxTools;

    return {
      ok: true,
      agent: {
        agentId: agent.agentId,
        installationId: release.installation.id,
        installationVersion: release.installation.version,
        releaseId: release.release.id,
        revisionId: release.revision.id,
        revisionDigest: release.revision.revisionDigest,
        candidateId: release.candidate.id,
        candidateDigest: release.candidate.candidateDigest,
        behaviorDigest: release.candidate.behaviorDigest,
        decisionId: release.decision.id,
        compilerVersion: release.candidate.compilerVersion,
        ...(release.storeInstallation ? { storeInstallation: release.storeInstallation } : {})
      },
      requirements,
      sessionCapabilities:
        spec.capabilityPolicy === 'session' &&
        requirements.deploymentTarget === 'platform' &&
        requirements.networkPolicy === 'isolated' &&
        requirements.sandboxProvider === null &&
        !release.graph &&
        !spec.workflowId &&
        !spec.research &&
        !spec.authoringExecution &&
        !pluginDeps.length &&
        !modelDeps.length &&
        !skillDeps.length &&
        !spec.connectorBindings?.length &&
        !spec.pluginBindings.length &&
        !release.storeInstallation,
      model,
      graphRelease: release.graph ? release : null,
      skills: skills.skills,
      tools: [
        ...tools.tools,
        ...connectors.tools,
        ...research.tools,
        ...sandboxTools.tools,
        ...(workflow.tool ? [workflow.tool] : [])
      ]
    };
  }

  private async agentConnectorTools(
    spec: ReleaseSpecView,
    principal: ExecutionPrincipal
  ): Promise<FactRefusal | { ok: true; tools: BoundTool[] }> {
    if (!spec.connectorBindings?.length) return { ok: true, tools: [] };
    if (!this.deps.sessionConnectors) return refuse('missing_service', '连接器授权服务暂不可用。');
    try {
      const tools = await this.deps.sessionConnectors(principal, spec.connectorBindings);
      if (new Set(tools.map((tool) => tool.capability)).size !== tools.length)
        return refuse('connector_unauthorized', '连接器操作重复。');
      return { ok: true, tools: [...tools] };
    } catch {
      return refuse('connector_unauthorized', '连接器授权已失效、已撤销或不允许当前账号使用');
    }
  }

  private graphPins(release: GraphConfigurationView): {
    plan: GraphPlan;
    artifactRevisionDigest: string;
    pins: ReleaseConfigurationView['models'];
    nodes: BoundGraph['nodes'];
  } {
    if (!release.graph) throw new Error('Graph 产物不可用。');
    const plan = verifyGraphPlan(release.graph.plan);
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const withoutArtifact = (deps: ReleaseSpecView['dependencyRequirements']) =>
      [...deps].filter((dep) => dep.kind !== 'artifact').sort((a, b) => order(a.id, b.id));
    if (
      stableJSON(withoutArtifact(plan.definition.dependencyRequirements)) !==
        stableJSON(withoutArtifact(release.spec.dependencyRequirements)) ||
      stableJSON(plan.definition.executionRequirements) !==
        stableJSON(release.spec.executionRequirements) ||
      stableJSON(plan.definition.pluginBindings) !== stableJSON(release.spec.pluginBindings) ||
      stableJSON('research' in plan.definition ? (plan.definition.research ?? null) : null) !==
        stableJSON(release.spec.research ?? null) ||
      stableJSON(
        'authoringExecution' in plan.definition
          ? (plan.definition.authoringExecution ?? null)
          : null
      ) !== stableJSON(release.spec.authoringExecution ?? null)
    )
      throw new Error('Graph 计划与已发布版本不匹配。');
    const dependencies = plan.definition.dependencyRequirements.filter(
      (dep) => dep.kind === 'model'
    );
    const models = release.configuration?.models ?? [];
    if (
      models.length !== dependencies.length ||
      new Set(models.map((pin) => pin.dependencyId)).size !== models.length
    )
      throw new Error('Graph 模型配置不完整或存在歧义。');
    const pins = dependencies
      .map((dep) => {
        const pin = models.find((model) => model.dependencyId === dep.id);
        if (!pin || pin.revisionDigest !== dep.revisionDigest)
          throw new Error('Graph 模型版本尚未解析。');
        return pin;
      })
      .sort((a, b) => order(a.dependencyId, b.dependencyId));
    const nodes = plan.nodes
      .flatMap(({ node }) => {
        const dependencyId =
          node.kind === 'ModelCall'
            ? node.config.modelCall.modelDependencyId
            : node.kind === 'AgentStep'
              ? node.config.agentStep.modelDependencyId
              : node.kind === 'IntentDetector'
                ? node.config.intentDetector.modelDependencyId
                : null;
        const parameters =
          node.kind === 'ModelCall'
            ? node.config.modelCall.parameters
            : node.kind === 'AgentStep'
              ? node.config.agentStep.parameters
              : undefined;
        return dependencyId
          ? [
              {
                nodeId: node.id,
                dependencyId,
                ...(parameters && Object.keys(parameters).length
                  ? { parameters: structuredClone(parameters) }
                  : {})
              }
            ]
          : [];
      })
      .sort((a, b) => order(a.nodeId, b.nodeId));
    return { plan, pins, nodes, artifactRevisionDigest: release.graph.artifactRevisionDigest };
  }

  private async graphFact(
    release: GraphConfigurationView,
    principal: ExecutionPrincipal
  ): Promise<FactRefusal | { ok: true; graph: BoundGraph }> {
    let description: ReturnType<ExecutionBindingAuthority['graphPins']>;
    try {
      description = this.graphPins(release);
    } catch {
      return refuse('missing_service', 'Graph 产物与模型依赖闭包无法验证。');
    }
    const models: BoundGraph['models'][number][] = [];
    for (const pin of description.pins) {
      const result = await this.modelFact(
        principal,
        pin.modelId,
        pin.modelCatalogId,
        undefined,
        undefined,
        pin.routing?.protocol ?? pin.routeProtocol
      );
      if (!result.ok) return result;
      if (
        modelDispatchDigest(result.model) !==
        modelDispatchDigest({ ...pin, identifier: pin.modelId })
      )
        return refuse('model_route_drift', 'Graph 模型已不再匹配其已发布标识。');
      models.push({
        dependencyId: pin.dependencyId,
        revisionDigest: pin.revisionDigest,
        model: result.model
      });
    }
    try {
      for (const node of description.nodes) {
        if (node.parameters)
          compileGenerationParameters(
            models.find((pin) => pin.dependencyId === node.dependencyId)!.model.routing?.protocol ??
              models.find((pin) => pin.dependencyId === node.dependencyId)!.model.routeProtocol,
            node.parameters,
            {}
          );
      }
    } catch (error) {
      return refuse(
        'model_parameters_invalid',
        error instanceof Error ? error.message : '模型生成参数无效。'
      );
    }
    return {
      ok: true,
      graph: {
        version: GRAPH_BINDING_VERSION,
        planDigest: description.plan.digest,
        definitionDigest: description.plan.definitionDigest,
        artifactRevisionDigest: description.artifactRevisionDigest,
        models,
        nodes: description.nodes
      }
    };
  }

  /**
   * The release's model choice: the durable configuration closure maps each
   * model dependency to an exact catalog model. Missing closure or missing
   * entry refuses — never a silent fallback to the principal default.
   */
  private async releaseModelIdentifier(
    modelDeps: readonly { id: string; kind: string; revisionDigest: string }[],
    configuration: ReleaseConfigurationView | null
  ): Promise<
    FactRefusal | { readonly ok: true; readonly model: ReleaseConfigurationView['models'][number] }
  > {
    if (!configuration)
      return refuse(
        'missing_service',
        '发布版本声明了模型依赖但没有已解析配置，已拒绝运行而不是使用默认模型。'
      );
    // This executor has one language-model slot. Never silently ignore other
    // declared model dependencies or accept ambiguous duplicate pins.
    if (modelDeps.length !== 1 || configuration.models.length > 1) {
      return refuse(
        'missing_service',
        `已发布配置必须恰好解析出一个模型；依赖：${modelDeps.map((dep) => dep.id).join(', ') || '(none)'}，已解析条目：${configuration.models.length}。`
      );
    }
    const dep = modelDeps[0]!;
    const entry = configuration.models.find((model) => model.dependencyId === dep.id);
    if (!entry || entry.revisionDigest !== dep.revisionDigest)
      return refuse('missing_service', `模型依赖 ${dep.id} 没有已解析的配置项，运行已被拒绝。`);
    return { ok: true, model: entry };
  }

  /**
   * Skill pins from the release configuration, verified against the skills
   * authority: exact revision, live, ready, and digest-covered including the
   * entry content bytes (v1 template digest / v2 entry asset digest).
   */
  private async releaseSkills(
    skillDeps: readonly { id: string; kind: string; revisionDigest: string }[],
    configuration: ReleaseConfigurationView | null,
    principal: ExecutionPrincipal,
    installedSkills?: readonly BoundSkill[]
  ): Promise<FactRefusal | { readonly ok: true; readonly skills: BoundSkill[] }> {
    const tenantId = principal.tenantId;
    if (skillDeps.length === 0)
      return installedSkills?.length
        ? refuse('agent_pin_drift', '已安装的 Agent 包含未声明的技能组件。')
        : { ok: true, skills: [] };
    if (!configuration)
      return refuse('missing_service', '发布版本声明了技能依赖但没有已解析配置，运行已被拒绝。');
    if (!this.deps.skills)
      return refuse('missing_service', '技能授权服务不可用，固定技能的运行已被拒绝。');
    const pins: BoundSkill[] = [];
    for (const dep of skillDeps) {
      const entry = configuration.skills.find((skill) => skill.dependencyId === dep.id);
      if (!entry || entry.revisionDigest !== dep.revisionDigest)
        return refuse(
          'missing_service',
          `技能依赖 ${dep.id} 没有匹配的已解析配置项，运行已被拒绝。`
        );
      let view: SkillRevisionView;
      try {
        view = await this.deps.skills.getRevision(tenantId, entry.revisionId);
      } catch {
        return refuse('skill_revoked', `技能版本 ${entry.revisionId} 已不存在。`);
      }
      const refusal = this.skillViewRefusal(view);
      if (refusal) return refusal;
      const sourceRefusal = await this.externalSkillRefusal(view, principal, entry.revisionId);
      if (sourceRefusal) return sourceRefusal;
      const pluginRefusal = await this.pluginKeyRefusal(view);
      if (pluginRefusal) return pluginRefusal;
      // Historical closures already sealed the exact revision ID alongside
      // its canonical manifest digest. Preserve them only when those actual
      // bytes still verify below; never accept an arbitrary legacy digest.
      if (
        view.publicationDigest !== dep.revisionDigest &&
        view.manifestDigest !== dep.revisionDigest
      )
        return refuse(
          'skill_revoked',
          `技能版本 ${entry.revisionId} 与已发布依赖的标识和内容不一致。`
        );
      // E01 round-5: metadata 'ready' is NOT executed-ready — the entry bytes
      // must actually load and digest-match before the pin is sealed, so a
      // run accepted here can always be assembled later.
      const loaded = await this.loadInstruction(
        this.deps.skills,
        tenantId,
        entry.revisionId,
        view.manifestDigest,
        view.entryContentDigest
      );
      if (!loaded.ok) return loaded;
      const installed = installedSkills?.find((pin) => pin.revisionId === entry.revisionId);
      if (installedSkills) {
        if (
          !installed?.storeInstallation ||
          installed.skillId !== view.skillId ||
          installed.revisionSourceDigest !== view.sourceDigest ||
          installed.manifestDigest !== view.manifestDigest ||
          installed.entryContentDigest !== view.entryContentDigest ||
          installed.storeInstallation.publicationDigest !== view.publicationDigest
        )
          return refuse('agent_pin_drift', '已安装的技能与获准的 Agent 依赖不一致。');
        const refusal = await this.installedSkillRefusal(principal, installed);
        if (refusal) return refusal;
      }
      pins.push({
        ...assetLocalization(view),
        skillId: view.skillId,
        revisionId: entry.revisionId,
        revisionSourceDigest: view.sourceDigest,
        manifestDigest: view.manifestDigest,
        entryContentDigest: view.entryContentDigest,
        ...(installed?.storeInstallation ? { storeInstallation: installed.storeInstallation } : {})
      });
    }
    if (
      installedSkills?.some(
        (installed) => !pins.some((pin) => pin.revisionId === installed.revisionId)
      )
    )
      return refuse('agent_pin_drift', '已安装的 Agent 包含未声明的技能组件。');
    return { ok: true, skills: pins };
  }

  /** View-level skill refusal for NEW seals (submission and fresh resolution). */
  private skillViewRefusal(view: SkillRevisionView): FactRefusal | null {
    if (view.revoked) return refuse('skill_revoked', '技能版本已被撤销。');
    if (view.status !== 'ready') return refuse('skill_bytes_missing', '技能版本尚未解析。');
    // B07/V92: archiving withdraws the skill from NEW seals — an archived
    // skill contributes nothing to runs that have not sealed yet.
    if (view.skillStatus !== undefined && view.skillStatus !== 'active')
      return refuse('skill_revoked', '所属技能已归档，新的固定项已被拒绝。');
    if (view.entryContentDigest === null || view.manifestDigest === null)
      return refuse(
        'skill_bytes_missing',
        '技能版本没有可验证的入口内容摘要，已拒绝而不是执行未验证的字节。'
      );
    return null;
  }

  /** New seals only. An already sealed pin stays frozen if the plugin is disabled later. */
  private async pluginKeyRefusal(view: SkillRevisionView): Promise<FactRefusal | null> {
    const keys = view.pluginKeys ?? [];
    if (keys.length === 0) return null;
    if (!this.deps.pluginEnabled)
      return refuse('missing_service', '技能插件依赖无法验证，运行已被拒绝。');
    for (const key of keys) {
      let enabled: boolean;
      try {
        enabled = await this.deps.pluginEnabled(key);
      } catch {
        return refuse('missing_service', `无法读取插件 ${key} 的启用状态，运行已被拒绝。`);
      }
      if (!enabled)
        return refuse('skill_plugin_unavailable', `插件 ${key} 未启用，技能绑定已被拒绝。`);
    }
    return null;
  }

  /**
   * Session input skill selection: each explicit {skillId, revisionId} is
   * re-verified against the skills authority — the revision must exist,
   * belong to the named skill, be live/ready, and its entry bytes must load
   * and digest-match before the pin is sealed. An installed selection resolves
   * through its current installation policy; the UI revision is only its last
   * observed version. Accepted bindings are revalidated above without resolving
   * their installation again (the same E01 round-5
   * guarantee the release path enforces). An id alone grants nothing.
   */
  private async selectedSkills(
    selections: readonly {
      skillId: string;
      revisionId: string;
      storeInstallationId?: string | undefined;
      storeInstallationRevisionId?: string | undefined;
    }[],
    principal: ExecutionPrincipal,
    caller: 'user' | 'catalog'
  ): Promise<FactRefusal | { readonly ok: true; readonly skills: BoundSkill[] }> {
    if (!this.deps.skills)
      return refuse('missing_service', '技能授权服务不可用，固定技能的运行已被拒绝。');
    const pins: BoundSkill[] = [];
    for (const selection of selections) {
      let installed: BoundSkill | undefined;
      if (selection.storeInstallationId !== undefined) {
        if (!this.deps.skills.resolveInstallation || !this.deps.skills.assertInstallation)
          return refuse('missing_service', '已安装技能的授权服务暂不可用。');
        try {
          installed = await this.deps.skills.resolveInstallation(
            principal,
            selection.storeInstallationId,
            selection.skillId,
            selection.storeInstallationRevisionId
          );
        } catch {
          return refuse('skill_revoked', '该技能安装当前未获准使用。');
        }
        if (
          !installed.storeInstallation ||
          installed.storeInstallation.installationId !== selection.storeInstallationId ||
          installed.skillId !== selection.skillId
        )
          return refuse('skill_selection_unauthorized', '技能选择与其安装不一致。');
      }
      const revisionId = installed?.revisionId ?? selection.revisionId;
      let view: SkillRevisionView;
      try {
        view = await this.deps.skills.getRevision(principal.tenantId, revisionId);
      } catch {
        return refuse('skill_revoked', `技能版本 ${revisionId} 已不存在。`);
      }
      if (view.skillId !== selection.skillId)
        return refuse('skill_selection_unauthorized', `技能版本 ${revisionId} 不属于所选技能。`);
      const refusal = this.skillViewRefusal(view);
      if (refusal) return refusal;
      const sourceRefusal = await this.externalSkillRefusal(
        view,
        principal,
        revisionId,
        installed,
        caller
      );
      if (sourceRefusal) return sourceRefusal;
      if (
        installed &&
        (installed.revisionSourceDigest !== view.sourceDigest ||
          installed.manifestDigest !== view.manifestDigest ||
          installed.entryContentDigest !== view.entryContentDigest)
      )
        return refuse('skill_revoked', '已安装技能的内容与其领域版本不一致。');
      const pluginRefusal = await this.pluginKeyRefusal(view);
      if (pluginRefusal) return pluginRefusal;
      const loaded = await this.loadInstruction(
        this.deps.skills,
        principal.tenantId,
        revisionId,
        view.manifestDigest,
        view.entryContentDigest
      );
      if (!loaded.ok) return loaded;
      if (installed) {
        const refusal = await this.installedSkillRefusal(principal, installed);
        if (refusal) return refusal;
      }
      pins.push({
        ...assetLocalization(view),
        ...(installed ? { storeInstallation: installed.storeInstallation } : {}),
        skillId: view.skillId,
        revisionId,
        revisionSourceDigest: view.sourceDigest,
        manifestDigest: view.manifestDigest,
        entryContentDigest: view.entryContentDigest
      });
    }
    return { ok: true, skills: pins };
  }

  /**
   * Loads the verified entry document ONCE and cross-checks it against the
   * pinned digests. Missing bytes, bytes that fail their own
   * digest, or a manifest that drifted are refusals — never silently
   * assembled content. The returned view's `text` is exactly the verified
   * bytes; there is deliberately no second read.
   */
  private async loadInstruction(
    authority: SkillAuthority,
    tenantId: string,
    revisionId: string,
    manifestDigest: string | null,
    entryContentDigest: string | null,
    context?: {
      signal?: AbortSignal;
      /** B07/V92: sealed pin digests — the read serves the frozen bytes. */
      pinned?: { manifestDigest: string; entryContentDigest: string };
    }
  ): Promise<{ readonly ok: true; readonly instruction: SkillInstructionView } | FactRefusal> {
    let instruction: SkillInstructionView;
    try {
      instruction = await authority.getInstruction(tenantId, revisionId, context);
      const current = await authority.getRevision(tenantId, revisionId);
      if (current.sourceTrust !== instruction.sourceTrust)
        return refuse('skill_bytes_missing', '读取指令期间技能来源信任已变化。');
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'skill_revoked')
        return refuse(
          'skill_revoked',
          error instanceof Error ? error.message : '技能版本已被撤销。'
        );
      return refuse(
        'skill_bytes_missing',
        error instanceof Error ? error.message : `技能版本 ${revisionId} 没有可验证的入口字节。`
      );
    }
    if (
      instruction.manifestDigest !== manifestDigest ||
      instruction.entryContentDigest !== entryContentDigest
    )
      return refuse(
        'skill_bytes_missing',
        `技能版本 ${revisionId} 的入口字节已不再匹配封存摘要，已拒绝而不是组装未验证的内容。`
      );
    return { ok: true, instruction };
  }

  /**
   * Plugin-backed tool facts: each spec plugin binding must have a matching
   * plugin dependency pin AND a durable candidate resolution at exactly the
   * pinned digest; the plugin-platform must hold a live installation of the
   * resolved package. The sealed operations are exactly the spec binding's
   * operations (bounded by the resolution's allowed set) — skills never widen
   * them. The capability is admitted under `plugin.<packageKey>` and must be
   * executable by a target the binding's requirements admit: a required
   * capability with no target refuses the run (never a silently narrowed
   * execution).
   */
  private async releaseTools(
    spec: ReleaseSpecView,
    pluginDeps: readonly { id: string; kind: string; revisionDigest: string }[],
    configuration: ReleaseConfigurationView | null,
    principal: ExecutionPrincipal,
    requirements: TargetRequirements
  ): Promise<FactRefusal | { readonly ok: true; readonly tools: BoundTool[] }> {
    if (spec.pluginBindings.length === 0) return { ok: true, tools: [] };
    if (!configuration)
      return refuse('missing_service', '发布版本声明了插件绑定但没有已解析配置，运行已被拒绝。');
    if (!this.deps.plugins)
      return refuse('missing_service', '插件授权服务不可用，依赖插件的运行已被拒绝。');
    let installations: PluginInstallationView[];
    let packages: PluginPackageView[];
    try {
      installations = await this.deps.plugins.listInstallations(principal.tenantId);
      packages = await this.deps.plugins.listPackages(principal.tenantId);
    } catch {
      return refuse('missing_service', '插件授权校验失败，运行已被拒绝（fail closed）。');
    }
    const tools: BoundTool[] = [];
    for (const binding of spec.pluginBindings) {
      const dep = pluginDeps.find((entry) => entry.id === binding.pluginDependencyId);
      if (!dep)
        return refuse(
          'missing_service',
          `插件绑定 ${binding.id} 没有固定的插件依赖，运行已被拒绝。`
        );
      const matching = configuration.plugins.filter(
        (entry) =>
          entry.dependencyId === dep.id &&
          (entry.bindingId === undefined || entry.bindingId === binding.id)
      );
      const resolution = matching.length === 1 ? matching[0] : undefined;
      if (!resolution || resolution.definitionRevisionDigest !== dep.revisionDigest)
        return refuse('missing_service', `插件依赖 ${dep.id} 没有匹配的已解析版本，运行已被拒绝。`);
      if (
        resolution.provider &&
        resolution.provider.definitionRevisionDigest !== resolution.definitionRevisionDigest
      )
        return refuse(
          'plugin_operation_revoked',
          `插件依赖 ${dep.id} 的提供方对应了不同的定义版本，运行已被拒绝。`
        );
      if (
        binding.packageSource &&
        (resolution.provider?.kind !== 'package' ||
          resolution.provider.sourceId !== binding.packageSource.installationHandle ||
          resolution.provider.sourceRevisionId !== binding.packageSource.componentKey)
      )
        return refuse('plugin_operation_revoked', '解析出的插件与已选安装组件不一致。');
      const excess = binding.operations.filter(
        (operation) => !resolution.allowedOperations.includes(operation)
      );
      if (excess.length > 0)
        return refuse(
          'plugin_operation_revoked',
          `插件绑定 ${binding.id} 声明了超出已解析授权的操作（${excess.join('/')}）。`
        );
      const exactPackageProvider = resolution.provider?.kind === 'package';
      const installation = exactPackageProvider
        ? installations.find((entry) => entry.id === resolution.provider?.sourceId)
        : undefined;
      const pkg = exactPackageProvider
        ? packages.find((entry) => entry.id === installation?.packageId)
        : packages.find((entry) => entry.packageKey === resolution.pluginKey);
      if (!pkg || pkg.status === 'withdrawn')
        return refuse(
          'plugin_operation_revoked',
          `插件 ${resolution.pluginKey} 没有可用的包，运行已被拒绝。`
        );
      const liveInstallation =
        installation ??
        installations.find(
          (entry) =>
            entry.packageId === pkg.id &&
            entry.revokedAt === null &&
            entry.desiredState === 'enabled' &&
            entry.observedState === 'active'
        );
      if (
        !liveInstallation ||
        liveInstallation.revokedAt !== null ||
        liveInstallation.desiredState !== 'enabled' ||
        liveInstallation.observedState !== 'active'
      )
        return refuse(
          'plugin_operation_revoked',
          `插件 ${resolution.pluginKey} 没有生效且启用的安装，运行已被拒绝。`
        );
      // A required capability with no executing target is a missing capability,
      // never a silently narrowed execution (the configuration is honored or
      // the run refuses — defect 2's "never ignore config" rule). The sealed
      // capabilityVersion is the version THE ADMITTED TARGET DECLARES (E01
      // round-5, the same declaration intent/claim/execute read); the package
      // version stays a pin fact only — two different concepts.
      const capability = pluginCapabilityId(resolution.pluginKey);
      const admissible = admissibleCapabilityTarget(this.deps.targets, capability, requirements);
      if (!admissible || !admissible.capability)
        return refuse(
          'unknown_capability',
          `插件 ${resolution.pluginKey} 需要能力 ${capability}，但没有满足绑定要求并声明该能力的执行目标，运行已被拒绝。`
        );
      const publication = this.deps.pluginPublicationOf
        ? await this.deps.pluginPublicationOf(liveInstallation.id)
        : undefined;
      const declaredOperations = declaredPluginOperations(admissible.capability);
      const unavailable = binding.operations.filter(
        (operation) => !declaredOperations?.includes(operation)
      );
      if (!declaredOperations || unavailable.length > 0)
        return refuse(
          'plugin_operation_revoked',
          `插件 ${resolution.pluginKey} 已不再提供已解析的操作 ${unavailable.join('/') || '(unknown)'}，运行已被拒绝。`
        );
      const tool: BoundTool = {
        capability,
        capabilityVersion: admissible.capability.version,
        ...(admissible.capability?.display
          ? { display: { ...admissible.capability.display } }
          : {}),
        plugin: {
          installationId: liveInstallation.id,
          installationControlVersion: liveInstallation.controlVersion,
          ...(resolution.resolutionDigest !== undefined
            ? { resolutionDigest: resolution.resolutionDigest }
            : {}),
          packageKey: pkg.packageKey,
          packageVersion: pkg.version,
          packageDigest: pkg.digest,
          ...(resolution.provider ? { provider: structuredClone(resolution.provider) } : {})
        },
        operations: [...binding.operations],
        // B03 sealed executor facts: the live registry's epoch pins the exact
        // instance dispatch resolves; the schema digest pins the accepted
        // input shape; the publication pins the generation backing the
        // installation (when the composition provides the mapping).
        ...executorSealFacts(this.deps.targets, admissible.capability),
        ...(publication ? { publicationId: publication } : {})
      };
      if (this.deps.plugins.validateTool) {
        try {
          if (!(await this.deps.plugins.validateTool(principal, tool)))
            return refuse('plugin_operation_revoked', '插件提供方的审批或来源已变化。');
        } catch {
          return refuse('plugin_operation_revoked', '插件提供方授权服务暂不可用。');
        }
      }
      tools.push(tool);
    }
    return { ok: true, tools };
  }

  /**
   * T4: seals the workflow sub-task tool from a configuration's pinned
   * workflows (§5.1.3 接纳时固定工作流配置). Exactly one workflow may be
   * pinned (§6.3 仅关联一个工作流); the pin rides the tool as the sealed
   * production revision, the declared operation set is the single `run`
   * action, and the capability version comes from the ADMISSIBLE target's
   * declaration (the same intent/claim/execute rule plugins follow). A
   * workflow pin with no admissible target refuses the run — never a
   * silently dropped binding.
   */
  private releaseWorkflowTool(
    configuration: ReleaseConfigurationView | null,
    requirements: TargetRequirements
  ): FactRefusal | { readonly ok: true; readonly tool: BoundTool | null } {
    const pins = configuration?.workflows ?? [];
    if (pins.length === 0) return { ok: true, tool: null };
    if (pins.length > 1)
      return refuse(
        'graph_semantics_unsupported',
        '每个 Agent 最多绑定一个工作流，当前配置绑定了多个。'
      );
    const admissible = admissibleCapabilityTarget(
      this.deps.targets,
      WORKFLOW_TASK_CAPABILITY_ID,
      requirements
    );
    if (!admissible || !admissible.capability)
      return refuse(
        'unknown_capability',
        '绑定的工作流需要 workflow.task 能力，但没有满足绑定要求并声明该能力的执行目标，运行已被拒绝。'
      );
    return {
      ok: true,
      tool: {
        capability: WORKFLOW_TASK_CAPABILITY_ID,
        capabilityVersion: admissible.capability.version,
        ...(admissible.capability?.display
          ? { display: { ...admissible.capability.display } }
          : {}),
        plugin: null,
        operations: ['run'],
        workflow: structuredClone(pins[0]!)
      }
    };
  }

  private async releaseAccess(
    principal: ExecutionPrincipal,
    agentId: string,
    release: InstalledReleaseView
  ) {
    if (!this.deps.account?.resourcesAvailable) return null;
    try {
      const root = release.resource ?? {
        kind: 'Agent' as const,
        id: agentId,
        releaseId: release.release.id
      };
      const resources = [
        ...('id' in root ? [root] : []),
        ...(release.configuration?.workflows ?? []).map((pin) => ({
          kind: 'Workflow' as const,
          id: pin.workflowId
        }))
      ];
      if (!resources.length || (await this.deps.account.resourcesAvailable(principal, resources)))
        return null;
    } catch {
      return refuse('missing_service', '资源授权服务暂不可用。');
    }
    return refuse('agent_selection_unauthorized', '该 Agent 或工作流当前账号不可用。');
  }

  /** Typed lifecycle failures → lean refusal reasons; anything else fails closed. */
  private mapLifecycleRefusal(error: unknown): FactRefusal {
    const code = (error as { code?: unknown }).code;
    const message = error instanceof Error ? error.message : 'Agent 授权校验失败。';
    switch (code) {
      case 'agent_admission_forbidden':
        return refuse('agent_selection_unauthorized', message);
      case 'agent_installation_not_found':
      case 'agent_installation_uninstalled':
        return refuse('installation_uninstalled', message);
      case 'agent_release_revoked':
      case 'agent_approval_revoked':
      case 'app_store_version_revoked':
      case 'app_store_operation_stale':
        return refuse('release_revoked', message);
      case 'agent_binding_drift':
      case 'app_store_source_drift':
        return refuse('agent_pin_drift', message);
      case 'agent_graph_unsupported':
        return refuse('graph_semantics_unsupported', message);
      default:
        return refuse('missing_service', 'Agent 授权校验失败，运行已被拒绝（fail closed）。');
    }
  }

  // -- dispatch-side liveness ------------------------------------------------

  /**
   * Dispatch-side pin liveness for a SEALED agent binding: the authority must
   * still answer exactly the pinned installation → release → revision →
   * candidate → decision chain. Store installations resolve the already sealed
   * revision while checking current controls; historical domain installations
   * retain their original current-release contract. Revocation always refuses.
   * installation.version
   * is a CAS counter, not identity — recorded as a fact at submission, never
   * re-matched.
   */
  private async agentPinRefusal(
    binding: ExecutionBinding
  ): Promise<{ refusal: FactRefusal | null; release: InstalledReleaseView | null }> {
    const pinned = binding.agent;
    if (!pinned) return { refusal: null, release: null };
    if (!this.deps.agents)
      return {
        refusal: refuse('missing_service', 'Agent 授权服务不可用，固定 Agent 的运行已被拒绝。'),
        release: null
      };
    let release: InstalledReleaseView;
    try {
      release = await this.deps.agents.resolveInstalledRelease({
        tenantId: binding.principal.tenantId,
        agentId: pinned.agentId,
        installationId: pinned.installationId,
        principal: binding.principal,
        pinned,
        workflowPins: binding.tools.flatMap((tool) => (tool.workflow ? [tool.workflow] : []))
      });
    } catch (error) {
      return { refusal: this.mapLifecycleRefusal(error), release: null };
    }
    const access = await this.releaseAccess(binding.principal, pinned.agentId, release);
    if (access) return { refusal: access, release: null };
    const mismatches: string[] = [];
    if (release.installation.id !== pinned.installationId) mismatches.push('installation');
    if (
      stableJSON(release.storeInstallation ?? null) !== stableJSON(pinned.storeInstallation ?? null)
    )
      mismatches.push('storeInstallation');
    if (release.release.id !== pinned.releaseId) mismatches.push('release');
    if (release.revision.id !== pinned.revisionId) mismatches.push('revision');
    if (release.revision.revisionDigest !== pinned.revisionDigest)
      mismatches.push('revisionDigest');
    if (release.candidate.id !== pinned.candidateId) mismatches.push('candidate');
    if (release.candidate.candidateDigest !== pinned.candidateDigest)
      mismatches.push('candidateDigest');
    if (release.candidate.behaviorDigest !== pinned.behaviorDigest)
      mismatches.push('behaviorDigest');
    if (release.decision.id !== pinned.decisionId) mismatches.push('decision');
    if (
      pinned.capabilityPolicy === 'session' &&
      (release.spec.capabilityPolicy !== 'session' || release.graph || release.storeInstallation)
    )
      mismatches.push('capabilityPolicy');
    if (pinned.storeInstallation) {
      const identity = (skill: BoundSkill) =>
        stableJSON({
          skillId: skill.skillId,
          revisionId: skill.revisionId,
          revisionSourceDigest: skill.revisionSourceDigest,
          manifestDigest: skill.manifestDigest,
          entryContentDigest: skill.entryContentDigest,
          storeInstallation: skill.storeInstallation ?? null
        });
      const expected = new Set(release.installedSkills?.map(identity));
      const actual = new Set(binding.skills.map(identity));
      if (
        !release.installedSkills ||
        expected.size !== actual.size ||
        [...expected].some((pin) => !actual.has(pin))
      )
        mismatches.push('installedSkills');
    }
    if (binding.graph) {
      try {
        const graph = this.graphPins(release);
        if (
          stableJSON(release.graph!.runtimeRequirements) !==
            stableJSON(binding.targetRequirements) ||
          graph.plan.digest !== binding.graph.planDigest ||
          graph.plan.definitionDigest !== binding.graph.definitionDigest ||
          graph.artifactRevisionDigest !== binding.graph.artifactRevisionDigest ||
          stableJSON(graph.nodes) !== stableJSON(binding.graph.nodes) ||
          graph.pins.length !== binding.graph.models.length ||
          graph.pins.some((pin) => {
            const sealed = binding.graph!.models.find(
              (entry) => entry.dependencyId === pin.dependencyId
            );
            return (
              !sealed ||
              sealed.revisionDigest !== pin.revisionDigest ||
              modelDispatchDigest(sealed.model) !==
                modelDispatchDigest({ ...pin, identifier: pin.modelId })
            );
          })
        )
          mismatches.push('graph');
      } catch {
        mismatches.push('graph');
      }
    } else if (release.graph) mismatches.push('graph');
    if (mismatches.length > 0)
      return {
        refusal: refuse(
          'agent_pin_drift',
          `已安装的 Agent 已不再匹配封存的固定项（${mismatches.join('/')}），已拒绝而不是执行不同内容。`
        ),
        release: null
      };
    return { refusal: null, release };
  }

  // -- model -----------------------------------------------------------------

  /**
   * Model fact at submission: the RELEASE's model when the spec pins one,
   * otherwise the principal's default (tenant preference → personal → first
   * enabled platform model), authorized through the policy and snapshotted
   * WITHOUT any credential. Catalog bindings seal logical identity and
   * ingress protocol; each gateway attempt validates the selected provider.
   * Personal direct-provider references retain their physical semantics. Never returns a null-model success: no default or no usable
   * route refuses the run.
   */
  private async modelFact(
    principal: ExecutionPrincipal,
    releaseModelIdentifier: string | null,
    catalogId?: string | null,
    parameters?: import('@keeco/model-adapters/providers/parameters').ModelParameterSelections,
    expectedRevision?: string,
    ingressProtocol?: string,
    defaults?: 'brief' | 'session'
  ): Promise<{ readonly ok: true; readonly model: BoundModel } | FactRefusal> {
    if (!this.deps.model)
      return refuse(
        'missing_service',
        '模型授权服务不可用（model authority unavailable）；已认证的运行将被拒绝，不会在未绑定模型的情况下执行。'
      );
    const subject = {
      tenantId: principal.tenantId,
      userId: principal.subject.id,
      ...(principal.accountAuthentication
        ? { accountAuthentication: principal.accountAuthentication }
        : {})
    };
    let identifier: string | null = releaseModelIdentifier;
    if (identifier === null) {
      try {
        identifier = await this.deps.model.defaultIdentifier(subject);
      } catch {
        return refuse('missing_service', '模型授权校验失败，运行已被拒绝（fail closed）。');
      }
    }
    if (!identifier)
      return refuse(
        'model_unavailable',
        '当前账号没有可用的默认模型（no enabled default model）；运行已被拒绝，不会在未绑定模型的情况下执行。'
      );
    const resolved = await this.resolveModelFact(
      this.deps.model,
      subject,
      identifier,
      catalogId,
      parameters,
      expectedRevision,
      ingressProtocol,
      defaults
    );
    if (!resolved.ok) return resolved;
    return { ok: true, model: resolved.model };
  }

  /** Re-resolves the pinned identifier and compares SEMANTIC digests. */
  private async modelDriftRefusal(binding: ExecutionBinding): Promise<FactRefusal | null> {
    const pins = binding.graph
      ? binding.graph.models.map((entry) => entry.model)
      : binding.model
        ? [binding.model]
        : [];
    for (const pinned of pins) {
      if (!this.deps.model)
        return refuse(
          'missing_service',
          '模型授权服务不可用（model authority unavailable）；固定模型的运行无法验证，已被拒绝。'
        );
      const subject = {
        ...(binding.principal.accountAuthentication
          ? { accountAuthentication: binding.principal.accountAuthentication }
          : {}),
        tenantId: binding.principal.tenantId,
        userId: binding.principal.subject.id
      };
      const resolved = await this.resolveModelFact(
        this.deps.model,
        subject,
        pinned.identifier,
        pinned.modelCatalogId,
        undefined,
        pinned.parameterProfileRevision,
        pinned.routing?.protocol ?? pinned.routeProtocol
      );
      if (!resolved.ok) return resolved;
      if (modelDispatchDigest(resolved.model) !== modelDispatchDigest(pinned))
        return refuse('model_route_drift', `模型 ${pinned.identifier} 已不再匹配封存的模型标识。`);
      if (resolved.model.parameterProfileDigest !== pinned.parameterProfileDigest)
        return refuse('model_parameter_profile_drift', '准入后模型参数档案已变化。');
    }
    return null;
  }

  private async resolveModelFact(
    authority: ModelAuthority,
    subject: {
      tenantId: string;
      userId: string;
      accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
    },
    identifier: string,
    catalogId?: string | null,
    parameters?: import('@keeco/model-adapters/providers/parameters').ModelParameterSelections,
    expectedRevision?: string,
    ingressProtocol?: string,
    defaults?: 'brief' | 'session'
  ): Promise<{ readonly ok: true; readonly model: BoundModel } | FactRefusal> {
    const chosen = expectedRevision !== undefined || Object.keys(parameters ?? {}).length > 0;
    let view: ResolvedModelView;
    try {
      const resolve = (optional: boolean) =>
        authority.resolveAuthorized(subject, identifier, catalogId, ingressProtocol, optional);
      view = await resolve(chosen || !!defaults);
      // Only a choice is worth more than the ability to continue on another service.
      if (view.failover && !chosen && defaults) view = await resolve(false);
    } catch (error) {
      if (error instanceof ModelAuthorityError) {
        if (error.code === 'model_not_authorized')
          return refuse('model_not_authorized', `模型 ${identifier} 当前无权使用。`);
        if (error.code === 'model_unavailable')
          return refuse('model_unavailable', `模型 ${identifier} 没有可用的路由。`);
      }
      return refuse('missing_service', '模型授权校验失败，运行已被拒绝（fail closed）。');
    }
    const fact = {
      ...(view.routing ? { routing: view.routing } : {}),
      identifier,
      modelCatalogId: view.modelCatalogId,
      routeId: view.routeId,
      providerId: view.providerId,
      routeProtocol: view.routeProtocol,
      upstreamModelId: view.upstreamModelId,
      providerBaseUrl: view.providerBaseUrl
    };
    try {
      const profile = parameterProfileOf(
        view.routing?.protocol ?? view.routeProtocol,
        view.protocolCapabilities
      );
      const initial = defaults ? sessionParameterDefaults(profile) : {};
      const values = resolveModelParameters(
        profile,
        {
          ...(defaults === 'brief' ? lowestEffort(profile, initial) : initial),
          ...parameters
        },
        expectedRevision
      );
      return {
        ok: true,
        model: {
          ...fact,
          semanticDigest: modelSemanticDigest(fact),
          ...(view.enterpriseProvided === true ? { enterpriseProvided: true } : {}),
          ...(view.modelOrigin ? { modelOrigin: view.modelOrigin } : {}),
          ...(profile
            ? {
                parameterProfileDigest: parameterProfileDigest(profile)!,
                parameterProfileRevision: profile.revision,
                parameters: values
              }
            : {})
        }
      };
    } catch (error) {
      return refuse(
        error instanceof ModelParameterError ? error.code : 'model_parameters_invalid',
        '模型参数档案或选择无效。'
      );
    }
  }

  // -- tools / skills / plugins (wire + dispatch) -----------------------------

  /**
   * Wire-declared tool authorization facts: every declared capability must be
   * executable by a target the binding's requirements admit, with the version
   * THAT target declares — the same admissible-target function the dispatcher
   * applies, so sealed facts and executed calls can never disagree.
   */
  private toolFacts(
    tools: readonly string[],
    requirements: TargetRequirements
  ): { readonly ok: true; readonly tools: BoundTool[] } | FactRefusal {
    const facts: BoundTool[] = [];
    for (const capability of tools) {
      if (capability.startsWith(retiredApplicationPrefix))
        return refuse('unknown_capability', '已下线的应用能力不能执行。');
      // E01 round-5: registration is not authorization. A plugin-shaped
      // capability on a FREE run has no release configuration to grant
      // operations — sealing it would poison every later dispatch (the
      // binding revalidates plugin facts on each claim). Refuse here, at the
      // earliest gate: plugins execute only through an installed release.
      if (capability.startsWith(PLUGIN_CAPABILITY_PREFIX))
        return refuse(
          'plugin_operation_revoked',
          `插件能力 ${capability} 不能在 free run 上获得授权；插件操作需要已安装的发布配置，仅注册表注册不授予任何权限。`
        );
      const admissible = admissibleCapabilityTarget(this.deps.targets, capability, requirements);
      if (!admissible)
        return refuse('unknown_capability', `没有满足绑定要求并声明 ${capability} 的执行目标。`);
      facts.push({
        capability,
        capabilityVersion: admissible.capability?.version ?? 'unresolved',
        ...(admissible.capability?.display
          ? { display: { ...admissible.capability.display } }
          : {}),
        ...(admissible.capability?.activity ? { activity: admissible.capability.activity } : {}),
        ...(admissible.capability?.sessionRole
          ? { sessionRole: admissible.capability.sessionRole }
          : {}),
        plugin: null,
        ...(admissible.capability?.operationActivities
          ? { operationActivities: admissible.capability.operationActivities }
          : {}),
        operations: []
      });
    }
    return { ok: true, tools: facts };
  }

  /** Pinned skill revisions must still be live, ready and digest-identical. */
  /**
   * B07/V92 freeze-the-pin: a sealed binding necessarily predates any later
   * revocation or archive of its pinned revisions, and the pin holds FIXED
   * bytes and source. Revalidation proves the freeze — the same revision
   * must still exist and still carry the SEALED digests. A later `revoked`
   * flag or archived skill does not unpin it; NEW seals (releaseSkills →
   * skillViewRefusal) refuse those states instead. Only drift from the
   * sealed digests, a lost revision identity, or bytes that can no longer
   * be produced refuse here.
   */
  private async externalSkillRefusal(
    view: SkillRevisionView,
    principal: ExecutionPrincipal,
    revisionId: string,
    pin?: BoundSkill,
    caller?: 'user' | 'catalog'
  ): Promise<FactRefusal | null> {
    if (caller === 'user' && view.pluginMember)
      return refuse('skill_selection_unauthorized', '插件技能不能被直接选择。');
    if (this.deps.account?.resourcesAvailable) {
      try {
        if (
          !(await this.deps.account.resourcesAvailable(principal, [
            {
              kind: 'Skill',
              id: view.skillId,
              revisionId,
              ...(pin?.storeInstallation
                ? { installationId: pin.storeInstallation.installationId }
                : {})
            }
          ]))
        )
          return refuse('skill_selection_unauthorized', '该技能当前账号不可用。');
      } catch {
        return refuse('missing_service', '资源授权服务暂不可用。');
      }
    }
    if (view.standardPlugin) {
      if (view.sourceTrust !== 'external' || pin?.storeInstallation || view.storePublication)
        return refuse('skill_selection_unauthorized', '技能发布来源不一致。');
      if (!this.deps.skills?.assertStandardRevision)
        return refuse('missing_service', '标准技能安装授权服务暂不可用。');
      try {
        const source = await this.deps.skills.assertStandardRevision(principal, revisionId);
        if (caller === 'user' && !source.standalone)
          return refuse('skill_selection_unauthorized', '插件技能不能被直接选择。');
        return null;
      } catch {
        return refuse('skill_selection_unauthorized', '该账号未获准使用此技能安装。');
      }
    }
    if (view.sourceTrust !== 'external' && !view.storePublication) return null;
    const source = view.storePublication;
    const installed = pin?.storeInstallation;
    if (
      view.sourceTrust !== 'external' ||
      !source ||
      !installed ||
      installed.itemId !== source.itemId ||
      installed.versionId !== source.versionId ||
      installed.artifactDigest !== source.artifactDigest ||
      installed.publicationDigest !== view.publicationDigest
    )
      return refuse('skill_selection_unauthorized', '外部技能需要其精确获准的安装发布版本。');
    return null;
  }
  private async installedSkillRefusal(
    principal: ExecutionPrincipal,
    pin: BoundSkill
  ): Promise<FactRefusal | null> {
    if (!this.deps.skills) return refuse('missing_service', '技能授权服务暂不可用。');
    try {
      const source = await this.externalSkillRefusal(
        await this.deps.skills.getRevision(principal.tenantId, pin.revisionId),
        principal,
        pin.revisionId,
        pin
      );
      if (source) return source;
    } catch {
      return refuse('skill_bytes_missing', '技能来源证明暂不可用。');
    }
    if (!pin.storeInstallation) return null;
    if (!this.deps.skills?.assertInstallation)
      return refuse('missing_service', '已安装技能的授权服务暂不可用。');
    try {
      await this.deps.skills.assertInstallation(principal, pin);
      return null;
    } catch {
      return refuse('skill_revoked', '该技能安装或来源已不再获准使用。');
    }
  }

  private async skillsRefusal(binding: ExecutionBinding): Promise<FactRefusal | null> {
    if (binding.skills.length === 0) return null;
    if (!this.deps.skills)
      return refuse('missing_service', '技能授权服务不可用，固定技能的运行已被拒绝。');
    for (const pinned of binding.skills) {
      const installed = await this.installedSkillRefusal(binding.principal, pinned);
      if (installed) return installed;
      let view: SkillRevisionView;
      try {
        view = await this.deps.skills.getRevision(binding.principal.tenantId, pinned.revisionId);
      } catch {
        // The pinned bytes can no longer even be produced — that is missing
        // bytes, not an unpinning.
        return refuse(
          'skill_bytes_missing',
          `技能版本 ${pinned.revisionId} 已不存在，无法生成固定内容字节。`
        );
      }
      if (view.skillId !== pinned.skillId)
        return refuse('skill_revoked', `技能版本 ${pinned.revisionId} 已不再匹配封存的技能标识。`);
      if (
        view.sourceDigest !== pinned.revisionSourceDigest ||
        view.manifestDigest !== pinned.manifestDigest ||
        view.entryContentDigest !== pinned.entryContentDigest
      )
        return refuse('skill_revoked', `技能版本 ${pinned.revisionId} 已不再匹配封存的摘要。`);
    }
    return null;
  }

  /**
   * Pinned plugin installations must still be live at the pinned content, AND
   * (E01 round-5) the CURRENT operation grant must still cover every sealed
   * operation: narrowing or removing `configuration.plugins[*].allowedOperations`
   * after acceptance refuses dispatch — identity digests matching is not
   * authorization to keep revoked operations. `release` is the CURRENT
   * installed-release view (null only for free-run bindings, which can never
   * carry plugin pins).
   */
  private async sessionToolFacts(
    principal: ExecutionPrincipal,
    selections: readonly SessionPluginSelection[],
    defaults: readonly BoundTool[],
    automatic = false,
    context = false
  ) {
    if (!selections.length)
      return { ok: true as const, tools: [...defaults], composition: undefined };
    if (!this.deps.sessionPlugins && !this.deps.sessionComposition)
      return refuse('missing_service', 'Cordis 会话插件解析器暂不可用。');
    try {
      const compose =
        context && automatic && this.deps.sessionPluginContext
          ? this.deps.sessionPluginContext
          : this.deps.sessionComposition;
      const resolved = compose
        ? await compose(principal, selections)
        : { tools: await this.deps.sessionPlugins!(principal, selections), composition: undefined };
      const tools = resolved.tools;
      const capabilities = new Set(tools.map((tool) => tool.capability));
      if (capabilities.size !== tools.length) return refuse('unknown_capability', '插件选择重复。');
      if (automatic) {
        if (defaults.some((tool) => capabilities.has(tool.capability)))
          return refuse('unknown_capability', '自动插件与可用工具重叠。');
        const modules = resolved.composition?.map((row) => row.entry.name) ?? [];
        if (new Set(modules).size !== modules.length)
          return refuse('unknown_capability', 'Cordis 会话模块冲突。');
      }
      const composedKeys = new Set(
        resolved.composition?.map((row) => sessionPluginSelectionKey(row.selection))
      );
      return {
        ok: true as const,
        composition:
          automatic && defaults.some((tool) => tool.capability === 'tools.load')
            ? resolved.composition?.map((entry) => ({ ...entry, onDemand: true as const }))
            : resolved.composition,
        tools: [
          ...defaults.filter((tool) => !capabilities.has(tool.capability)),
          ...tools.map((tool): BoundTool =>
            automatic &&
            !tool.cordis &&
            tool.plugin &&
            tool.sessionPlugin &&
            !('cordis' in tool.sessionPlugin) &&
            !composedKeys.has(sessionPluginSelectionKey(tool.sessionPlugin))
              ? { ...tool, automaticSessionPlugin: true }
              : tool
          )
        ]
      };
    } catch {
      return refuse('plugin_operation_revoked', '所选插件暂不可用。');
    }
  }

  private async automaticSessionToolFacts(
    principal: ExecutionPrincipal,
    candidates: readonly SessionPluginSelection[],
    defaults: readonly BoundTool[],
    context = false
  ) {
    const all = await this.sessionToolFacts(principal, candidates, defaults, true, context);
    if (all.ok) return all;
    // Try the common case in one composition. A changed install, competing
    // adapter or unavailable dependency must leave the independently usable
    // tool surface intact, including the host's general tools.
    const accepted: SessionPluginSelection[] = [];
    let result: Extract<Awaited<ReturnType<typeof this.sessionToolFacts>>, { ok: true }> = {
      ok: true,
      tools: [...defaults],
      composition: undefined
    };
    for (const candidate of candidates) {
      const selected = await this.sessionToolFacts(
        principal,
        [...accepted, candidate],
        defaults,
        true,
        context
      );
      if (!selected.ok) continue;
      accepted.push(candidate);
      result = selected;
    }
    return result;
  }

  /** Reuse dispatch's installation check for each automatic product on the tool surface.
   * A withdrawn optional product cannot hide a sibling product or the general tools. */
  async availableAutomaticTools(
    binding: ExecutionBinding,
    capabilities?: readonly string[]
  ): Promise<ReadonlySet<string>> {
    if (!isBindingIntact(binding)) return new Set();
    const groups = new Map<string, BoundTool[]>();
    for (const tool of binding.tools) {
      if (
        !tool.automaticSessionPlugin ||
        !tool.sessionPlugin ||
        (capabilities && !capabilities.includes(tool.capability))
      )
        continue;
      const key = sessionPluginSelectionKey(tool.sessionPlugin);
      const group = groups.get(key) ?? [];
      group.push(tool);
      groups.set(key, group);
    }
    const rows = await Promise.allSettled(
      [...groups.values()].map(async (group) => {
        const refusal = await this.pluginsRefusal(binding, null, undefined, group[0]!.capability);
        return refusal ? [] : group.map((tool) => tool.capability);
      })
    );
    return new Set(rows.flatMap((row) => (row.status === 'fulfilled' ? row.value : [])));
  }

  private async pluginsRefusal(
    binding: ExecutionBinding,
    release: InstalledReleaseView | null,
    debugConfiguration?: ReleaseConfigurationView | null,
    capabilityId?: string | null
  ): Promise<FactRefusal | null> {
    const selectedTool = binding.tools.find((tool) => tool.capability === capabilityId);
    const composition = binding.pluginComposition?.filter(
      (entry) =>
        !entry.onDemand ||
        (selectedTool?.sessionPlugin &&
          sessionPluginSelectionKey(entry.selection) ===
            sessionPluginSelectionKey(selectedTool.sessionPlugin))
    );
    if (composition?.length) {
      try {
        if (!this.deps.sessionComposition) throw new Error('缺少 Cordis 组合授权服务。');
        const current = await this.deps.sessionComposition(binding.principal, [
          ...new Map(
            composition.map((entry) => [JSON.stringify(entry.selection), entry.selection])
          ).values()
        ]);
        if (!current.composition.length) throw new Error('Cordis 组合已不再可用。');
      } catch {
        return refuse('plugin_operation_revoked', 'Cordis 会话组合暂不可用。');
      }
    }
    const selectedAutomatic = binding.tools.find(
      (tool) =>
        tool.capability === capabilityId && tool.automaticSessionPlugin && tool.sessionPlugin
    )?.sessionPlugin;
    const selectedKey = selectedAutomatic ? sessionPluginSelectionKey(selectedAutomatic) : null;
    const sessionTools = binding.tools.filter((tool) => {
      if (isOnDemandSessionTool(tool, binding.pluginComposition) && !tool.automaticSessionPlugin)
        return (
          !!selectedTool?.sessionPlugin &&
          !!tool.sessionPlugin &&
          sessionPluginSelectionKey(tool.sessionPlugin) ===
            sessionPluginSelectionKey(selectedTool.sessionPlugin)
        );
      if (!tool.automaticSessionPlugin) return tool.sessionPlugin || tool.cordis;
      return tool.sessionPlugin && sessionPluginSelectionKey(tool.sessionPlugin) === selectedKey;
    });
    if (sessionTools.length) {
      try {
        if (!this.deps.sessionPlugins) throw new Error('缺少会话插件授权服务。');
        const selected = new Map(
          sessionTools.map((tool) => {
            const selection = tool.sessionPlugin ?? {
              cordis: {
                sourceNamespace: tool.cordis!.sourceNamespace,
                packageKey: tool.cordis!.packageKey
              },
              operations: [...tool.cordis!.selectionOperations]
            };
            return [JSON.stringify(selection), selection];
          })
        );
        const current = await this.deps.sessionPlugins(binding.principal, [...selected.values()]);
        // Recheck current permission while retaining the run's original version
        // and executor pin. A new catalog version never rewrites a running task.
        if (
          current.length !== sessionTools.length ||
          sessionTools.some(
            (tool) =>
              !current.some(
                (live) =>
                  live.capability === tool.capability &&
                  (!tool.automaticSessionPlugin ||
                    live.capabilityVersion === tool.capabilityVersion) &&
                  (!tool.sessionPlugin ||
                    !('installationId' in tool.sessionPlugin) ||
                    (!tool.automaticSessionPlugin &&
                      tool.sessionPlugin.versionPolicy !== 'pinned') ||
                    (live.sessionPlugin &&
                      'installationId' in live.sessionPlugin &&
                      live.sessionPlugin.installationId === tool.sessionPlugin.installationId &&
                      live.sessionPlugin.controlVersion === tool.sessionPlugin.controlVersion &&
                      live.publicationId === tool.publicationId &&
                      live.plugin?.installationId === tool.plugin?.installationId &&
                      live.plugin?.installationControlVersion ===
                        tool.plugin?.installationControlVersion &&
                      live.plugin?.packageDigest === tool.plugin?.packageDigest &&
                      (tool.plugin?.provider?.protocol !== 'mcp' ||
                        stableJSON(live.plugin?.provider) === stableJSON(tool.plugin.provider)))) &&
                  tool.operations.every((op) => live.operations.includes(op))
              )
          )
        )
          return refuse('plugin_operation_revoked', 'Cordis 会话操作已撤销。');
      } catch {
        return refuse('plugin_operation_revoked', 'Cordis 会话插件暂不可用。');
      }
    }
    const pinned = binding.tools.filter(
      (tool) =>
        !tool.sessionPlugin &&
        (tool.plugin !== null || tool.capability.startsWith(PLUGIN_CAPABILITY_PREFIX))
    );
    if (pinned.length === 0) return null;
    if (!this.deps.plugins)
      return refuse('missing_service', '插件授权服务不可用，依赖插件的运行已被拒绝。');
    let installations: PluginInstallationView[];
    let packages: PluginPackageView[];
    try {
      installations = await this.deps.plugins.listInstallations(binding.principal.tenantId);
      packages = await this.deps.plugins.listPackages(binding.principal.tenantId);
    } catch {
      return refuse('missing_service', '插件授权校验失败，调用已被拒绝（fail closed）。');
    }
    if (!release && !debugConfiguration) {
      if (!this.deps.sessionPlugins || pinned.some((t) => !t.plugin))
        return refuse('plugin_operation_revoked', '自由运行的插件授权服务暂不可用。');
      try {
        const live = await this.deps.sessionPlugins(
          binding.principal,
          pinned.map((t) => ({
            installationId: t.plugin!.installationId,
            controlVersion: t.plugin!.installationControlVersion,
            operations: [...t.operations]
          }))
        );
        if (stableJSON(live) !== stableJSON(pinned))
          return refuse('plugin_operation_revoked', '原生会话插件绑定已变化。');
      } catch {
        return refuse('plugin_operation_revoked', '原生会话插件授权已撤销。');
      }
      return null;
    }
    for (const tool of pinned) {
      if (this.deps.plugins.validateTool) {
        try {
          if (!(await this.deps.plugins.validateTool(binding.principal, tool)))
            return refuse('plugin_operation_revoked', '插件提供方的审批或来源已变化。');
        } catch {
          return refuse('plugin_operation_revoked', '插件提供方授权服务暂不可用。');
        }
      }
      const pin = tool.plugin;
      if (pin) {
        const installation = installations.find((row) => row.id === pin.installationId);
        const pkg = packages.find((row) => row.id === installation?.packageId);
        if (
          !installation ||
          !pkg ||
          installation.revokedAt !== null ||
          installation.desiredState !== 'enabled' ||
          installation.observedState !== 'active' ||
          pkg.status === 'withdrawn' ||
          pkg.packageKey !== pin.packageKey ||
          pkg.version !== pin.packageVersion ||
          pkg.digest !== pin.packageDigest
        )
          return refuse(
            'plugin_operation_revoked',
            `支撑 ${tool.capability} 的插件安装 ${pin.installationId} 在固定版本上已不再生效。`
          );
      }
      // Current operation grant: the live configuration must still authorize
      // every sealed operation of this plugin-backed capability — for release
      // runs the installed release's, for debug runs the snapshot's sealed
      // capability evidence (the same contract shape).
      if (tool.capability.startsWith(PLUGIN_CAPABILITY_PREFIX)) {
        const pluginKey = tool.capability.slice(PLUGIN_CAPABILITY_PREFIX.length);
        const grants =
          (debugConfiguration ?? release?.configuration)?.plugins.filter(
            (entry) =>
              entry.pluginKey === pluginKey &&
              (pin?.resolutionDigest === undefined ||
                entry.resolutionDigest === pin.resolutionDigest)
          ) ?? [];
        const grant = grants.length === 1 ? grants[0] : undefined;
        const narrowed = tool.operations.filter(
          (operation) => !grant?.allowedOperations.includes(operation)
        );
        const providerDrift =
          pin?.provider !== undefined &&
          (!grant?.provider || stableJSON(grant.provider) !== stableJSON(pin.provider));
        const resolutionDrift =
          pin?.resolutionDigest !== undefined && grant?.resolutionDigest !== pin.resolutionDigest;
        if (!grant || narrowed.length > 0 || providerDrift || resolutionDrift)
          return refuse(
            'plugin_operation_revoked',
            !grant
              ? `插件 ${pluginKey} 已不再具有已解析的操作授权，调用已被拒绝。`
              : resolutionDrift
                ? `插件 ${pluginKey} 已不再匹配封存的候选解析结果，调用已被拒绝。`
                : providerDrift
                  ? `插件 ${pluginKey} 已不再匹配封存的提供方版本，调用已被拒绝。`
                  : `插件 ${pluginKey} 的操作 ${narrowed.join('/')} 超出了当前授权，已拒绝调用而不是执行已撤销的操作。`
          );
        const admissible = admissibleCapabilityTarget(
          this.deps.targets,
          tool.capability,
          binding.targetRequirements
        );
        if (!admissible?.capability || admissible.capability.version !== tool.capabilityVersion)
          return refuse(
            'plugin_operation_revoked',
            `插件 ${pluginKey} 已不再具有本次运行封存的执行目标版本，调用已被拒绝。`
          );
        const declaredOperations = declaredPluginOperations(admissible.capability);
        const unavailable = tool.operations.filter(
          (operation) => !declaredOperations?.includes(operation)
        );
        if (!declaredOperations || unavailable.length > 0)
          return refuse(
            'plugin_operation_revoked',
            `插件 ${pluginKey} 已不再提供封存的操作 ${unavailable.join('/') || '(unknown)'}，调用已被拒绝。`
          );
      }
    }
    return null;
  }

  private async restrictSkillTools(
    principal: ExecutionPrincipal,
    pins: readonly BoundSkill[],
    tools: readonly BoundTool[]
  ): Promise<BoundTool[]> {
    if (!pins.length || !this.deps.skills) return [...tools];
    const sources: (SkillInstallation | 'hub' | null)[] = [];
    for (const pin of pins) {
      try {
        const view = await this.deps.skills.getRevision(principal.tenantId, pin.revisionId);
        if (!view.sourceTrust) continue;
        if (view.sourceTrust === 'hub') {
          sources.push('hub');
          continue;
        }
        const source =
          view.standardPlugin && !pin.storeInstallation
            ? await this.deps.skills.assertStandardRevision?.(principal, pin.revisionId)
            : null;
        sources.push(source ?? null);
      } catch {
        sources.push(null);
      }
    }
    if (!sources.length) return [...tools];
    return tools.filter((tool) => {
      const selected = tool.sessionPlugin;
      const plugin = tool.plugin;
      if (
        plugin &&
        selected &&
        'installationId' in selected &&
        selected.versionPolicy === 'pinned' &&
        selected.installationId === plugin.installationId &&
        selected.controlVersion === plugin.installationControlVersion
      ) {
        const provider = plugin.provider;
        // Hub skills have no enclosing plugin. Only an independently selected,
        // approved MCP operation can furnish their external tool access.
        const compatible = sources.every((source) =>
          source === 'hub'
            ? provider?.protocol === 'mcp'
            : source?.installationId === plugin.installationId &&
              source.packageDigest === plugin.packageDigest &&
              source.controlVersion === selected.controlVersion
        );
        if (!compatible) return false;
        if (provider?.protocol === 'mcp')
          return (
            provider.sourceId === plugin.installationId &&
            provider.sourceRevisionDigest === plugin.packageDigest &&
            tool.operations.length > 0 &&
            tool.operations.every((operation) =>
              selected.operations.includes(provider.sourceRevisionId + '#' + operation)
            )
          );
        // Native bundles expose their approved generation's operations through a single executor.
        if (tool.publicationId && tool.capability === 'plugin.native-' + plugin.installationId)
          return tool.operations.every((operation) => selected.operations.includes(operation));
      }
      return (
        !plugin &&
        !selected &&
        !tool.component &&
        !tool.connector &&
        !tool.cordis &&
        !tool.application &&
        !/^(web|http|network|browser|plugin|mcp|a2a|external|shell|exec|code|terminal|process)([.:]|$)/.test(
          tool.capability
        )
      );
    });
  }

  /** Seals a catalog skill for one read; the parent run keeps its own tool and instruction binding. */
  private async catalogSkillBinding(
    binding: ExecutionBinding,
    selection: CatalogSkillSelection,
    signal?: AbortSignal
  ) {
    const admitted = binding.catalogCandidates?.find(
      (row) => row.kind === 'skill' && row.id === selection.id
    );
    if (
      !isBindingIntact(binding) ||
      !admitted ||
      admitted.digest !== executionValueDigest(selection) ||
      !inheritsSessionCapabilities(binding) ||
      binding.graph ||
      binding.agentDebug ||
      binding.catalogConsultation ||
      binding.principal.delegatedBy ||
      binding.principal.subject.kind !== 'user'
    )
      return refuse('skill_selection_unauthorized', '该技能不在当前会话目录中。');
    signal?.throwIfAborted();
    const selected = await this.selectedSkills(selection.skills, binding.principal, 'catalog');
    if (!selected.ok) return selected;
    if (selected.skills.some((skill, i) => skill.revisionId !== selection.skills[i]?.revisionId))
      return refuse('skill_revoked', '所选安装已变化。');
    return {
      ok: true as const,
      binding: buildExecutionBinding({ ...binding, skills: selected.skills })
    };
  }

  async catalogInstructionsFor(
    binding: ExecutionBinding,
    selection: CatalogSkillSelection,
    context: { signal?: AbortSignal; runId: string }
  ) {
    const sealed = await this.catalogSkillBinding(binding, selection, context.signal);
    return sealed.ok ? this.instructionsFor(sealed.binding, context) : sealed;
  }

  async catalogReferenceFor(
    binding: ExecutionBinding,
    selection: CatalogSkillSelection,
    revisionId: string,
    path: string,
    context: { signal?: AbortSignal; runId: string }
  ) {
    const sealed = await this.catalogSkillBinding(binding, selection, context.signal);
    return sealed.ok ? this.referenceFor(sealed.binding, revisionId, path, context) : sealed;
  }

  async referenceFor(
    binding: ExecutionBinding,
    revisionId: string,
    path: string,
    context?: { signal?: AbortSignal; runId?: string }
  ) {
    if (!isBindingIntact(binding)) return refuse('binding_digest_drift', '技能绑定已变化。');
    context?.signal?.throwIfAborted();
    const pin = binding.skills.find((item) => item.revisionId === revisionId);
    if (!pin?.manifestDigest || !pin.entryContentDigest || !this.deps.skills?.getReference)
      return refuse('skill_bytes_missing', '固定的技能引用暂不可用。');
    const installed = await this.installedSkillRefusal(binding.principal, pin);
    if (installed) return installed;
    const { sourceTrust } = await this.deps.skills.getRevision(
      binding.principal.tenantId,
      revisionId
    );
    const document = await this.deps.skills.getReference(
      binding.principal.tenantId,
      revisionId,
      path,
      {
        ...(context?.signal ? { signal: context.signal } : {}),
        pinned: { manifestDigest: pin.manifestDigest, entryContentDigest: pin.entryContentDigest }
      }
    );
    if (document.manifestDigest !== pin.manifestDigest)
      return refuse('skill_bytes_missing', '参考清单与已批准的固定版本不一致（approved pin）。');
    const current = await this.installedSkillRefusal(binding.principal, pin);
    if (current) return current;
    await this.deps.skillUses?.record({
      useKind: 'read',
      tenantId: binding.principal.tenantId,
      principal: { kind: binding.principal.subject.kind, id: binding.principal.subject.id },
      runId: context?.runId ?? null,
      skillId: pin.skillId,
      revisionId,
      manifestDigest: pin.manifestDigest,
      entryContentDigest: pin.entryContentDigest,
      referenceDigests: [document.contentDigest]
    });
    return { ok: true as const, ...document, ...(sourceTrust ? { sourceTrust } : {}) };
  }

  // -- instruction assembly -------------------------------------

  /**
   * Verified instruction content for a sealed binding's skill pins, in pin
   * order: each entry document is loaded fresh (v1 template / v2 artifact
   * bytes), digest-matched against the PINNED digests, and returned verbatim.
   * Any failure refuses — the caller must not create the model call, so
   * missing bytes, corrupt bytes and revoked revisions all mean zero model
   * requests.
   */
  async instructionsFor(
    binding: ExecutionBinding,
    context?: { signal?: AbortSignal; runId?: string }
  ): Promise<
    | {
        readonly ok: true;
        readonly instructions: readonly {
          revisionId: string;
          text: string;
          sourceTrust?: 'hub' | 'external';
        }[];
      }
    | { readonly ok: false; readonly reason: SubmissionRefusal; readonly message: string }
  > {
    const instructions: { revisionId: string; text: string; sourceTrust?: 'hub' | 'external' }[] =
      [];
    if (!isBindingIntact(binding)) return refuse('binding_digest_drift', '指令绑定已变化。');
    if (binding.applicationInstructions?.length)
      return refuse('skill_revoked', '该任务使用了已下线的应用技能。');
    if (binding.agent) {
      const checked = await this.agentPinRefusal(binding);
      if (checked.refusal) return checked.refusal;
      const published = checked.release?.spec.instructions;
      if (!published)
        return {
          ok: false,
          reason: 'missing_service',
          message: '已发布 Agent 的指令暂不可用，固定运行无法组装指令。'
        };
      if (published.system.trim())
        instructions.push({ revisionId: binding.agent.revisionId, text: published.system });
    }
    if (binding.skills.length === 0) return { ok: true, instructions };
    if (!this.deps.skills)
      return {
        ok: false,
        reason: 'missing_service',
        message: '技能授权服务不可用，固定技能运行无法组装指令。'
      };
    for (const pinned of binding.skills) {
      // A seal without content digests cannot PROVE frozen bytes (B07/V92
      // requires digest equality); the seal path itself verifies digests
      // before pinning, so reaching here with null means a legacy or corrupt
      // binding — refuse rather than assemble unprovable content.
      if (pinned.manifestDigest === null || pinned.entryContentDigest === null)
        return {
          ok: false,
          reason: 'skill_bytes_missing',
          message: `技能版本 ${pinned.revisionId} 封存时没有内容摘要，无法证明冻结字节。`
        };
      const installed = await this.installedSkillRefusal(binding.principal, pinned);
      if (installed) return installed;
      // B07/V92 freeze: dispatch assembly reads the SEALED pin's frozen
      // bytes — a since-revoked revision still serves exactly these digests.
      const loaded = await this.loadInstruction(
        this.deps.skills,
        binding.principal.tenantId,
        pinned.revisionId,
        pinned.manifestDigest,
        pinned.entryContentDigest,
        {
          ...(context?.signal ? { signal: context.signal } : {}),
          pinned: {
            manifestDigest: pinned.manifestDigest,
            entryContentDigest: pinned.entryContentDigest
          }
        }
      );
      if (!loaded.ok) return { ok: false, reason: loaded.reason, message: loaded.message };
      const current = await this.installedSkillRefusal(binding.principal, pinned);
      if (current) return current;
      instructions.push({
        revisionId: pinned.revisionId,
        text: loaded.instruction.text,
        ...(loaded.instruction.sourceTrust ? { sourceTrust: loaded.instruction.sourceTrust } : {})
      });
      // §7.5 use evidence: verified bytes were actually served for this run.
      this.recordSkillUse('read', binding, pinned, context?.runId ?? null);
    }
    // Assembly accepted: the ledger row persists these pins, so 'applied'
    // now has run-backed adoption evidence for every sealed skill.
    for (const pinned of binding.skills) {
      const current = await this.installedSkillRefusal(binding.principal, pinned);
      if (current) return current;
    }
    for (const pinned of binding.skills)
      this.recordSkillUse('applied', binding, pinned, context?.runId ?? null);
    return { ok: true, instructions };
  }

  /** Fire-and-forget use-fact emission; recorder errors are swallowed by design. */
  private recordSkillUse(
    useKind: 'read' | 'applied',
    binding: ExecutionBinding,
    pinned: BoundSkill,
    runId: string | null
  ): void {
    const recorder = this.deps.skillUses;
    if (!recorder) return;
    void (async () => {
      try {
        await recorder.record({
          useKind,
          tenantId: binding.principal.tenantId,
          principal: { kind: binding.principal.subject.kind, id: binding.principal.subject.id },
          runId,
          skillId: pinned.skillId,
          revisionId: pinned.revisionId,
          manifestDigest: pinned.manifestDigest,
          entryContentDigest: pinned.entryContentDigest
        });
      } catch {
        // Telemetry must never fail admission or dispatch.
      }
    })();
  }
}

function refuse<R extends SubmissionRefusal | DispatchRefusal>(
  reason: R,
  message: string
): Refusal<R> {
  return { ok: false as const, reason, message };
}

/**
 * C3 narrowing check, per dimension, with the legacy empty-array semantics
 * (empty = unrestricted): the CURRENT ceiling must COVER the ACCEPTED one —
 * an accepted unrestricted dimension requires an unrestricted current one,
 * and an accepted restricted dimension requires the current one to be
 * unrestricted or a superset. Exact-value containment (no wildcard
 * re-interpretation): a scope entry whose string was edited is drift, and
 * drift refuses rather than guessing an equivalence.
 */
function uncoveredScopeDimensions(
  accepted: ServiceScopeCeiling,
  current: ServiceScopeCeiling
): string[] {
  const uncovered: string[] = [];
  for (const dimension of [
    'scopes',
    'endpointScope',
    'modelScope',
    'workspaceScope',
    'ipAllowlist'
  ] as const) {
    const wanted = accepted[dimension];
    const have = current[dimension];
    const covered =
      wanted.length === 0
        ? have.length === 0
        : have.length === 0 || wanted.every((entry) => have.includes(entry));
    if (!covered) uncovered.push(dimension);
  }
  return uncovered;
}

// ---------------------------------------------------------------------------
// B03 sealed executor facts
// ---------------------------------------------------------------------------

/**
 * Executor facts sealed with every plugin-backed tool: the live
 * registry's epoch (pinned dispatch) and a digest over the capability's
 * model-facing input schema. Both are omitted — never guessed — when no
 * target in the array exposes a registry, preserving the historical binding
 * shape.
 */
export function executorSealFacts(
  targets: readonly ExecutionTarget[],
  capability: Pick<
    ToolCapability,
    'inputSchema' | 'activity' | 'operationActivities' | 'sessionRole'
  >
): Pick<
  BoundTool,
  'executorEpoch' | 'schemaDigest' | 'activity' | 'operationActivities' | 'sessionRole'
> {
  const registryTarget = targets.find(
    (target): target is PluginExecutionTarget =>
      target instanceof PluginExecutionTarget && target.executorRegistry !== null
  );
  const facts: { executorEpoch?: number; schemaDigest?: string } = {};
  if (registryTarget) facts.executorEpoch = registryTarget.executorRegistry!.snapshotEpoch;
  if (capability.inputSchema !== undefined)
    facts.schemaDigest = `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(
      stableSchemaText(capability.inputSchema)
    )}`;
  return {
    ...facts,
    ...(capability.activity ? { activity: capability.activity } : {}),
    ...(capability.sessionRole ? { sessionRole: capability.sessionRole } : {}),
    ...(capability.operationActivities
      ? { operationActivities: capability.operationActivities }
      : {})
  };
}

/** Deterministic text for a capability schema: sorted keys, no key order leaks. */
function stableSchemaText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSchemaText).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableSchemaText((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
