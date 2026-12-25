import {
  pluginComponentBindingSchema,
  sessionPluginSelectionKey,
  localizedAssetField,
  appInvocationReferenceSchema,
  appCapabilityDisplaySchema,
  appPackagePathSchema,
  externalAgentProviderSchema,
  sessionActivitySchema,
  sessionToolRoleSchema,
  type AppCapabilityDisplay,
  type AppInvocationCapabilityReference
} from '@keeco/contracts';
import {
  assetLocalization,
  assetLocalizationSchema,
  type AssetLocalization
} from '@keeco/contracts';
import type {
  PrincipalSource,
  MachinePrincipalSource,
  PrincipalSubject,
  ServiceScopeCeiling,
  ExecutionPrincipal,
  BoundModel,
  BoundPlugin,
  InvocationContext
} from '@keeco/agent-protocol';
import { modelSemanticDigest, modelDispatchDigest } from '@keeco/agent-protocol';
export type {
  PrincipalSource,
  MachinePrincipalSource,
  PrincipalSubject,
  ServiceScopeCeiling,
  BoundMachineAuthorization,
  ExecutionPrincipal,
  BoundModel,
  BoundPlugin,
  InvocationContext
} from '@keeco/agent-protocol';
export { modelSemanticDigest, modelDispatchDigest } from '@keeco/agent-protocol';
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import { isEntityId, newEntityId } from '@keeco/ids';
import { assertBoundGraph, modelForBoundCall, type BoundGraph } from './graph-binding.js';
import { goalOperationVersions } from './goal-operations.generated.js';
import type { RunBudget } from '@keeco/contracts';
import {
  resourceIdsSchema,
  runBudgetSchema,
  modelParameterSelectionsSchema
} from '@keeco/contracts';

/**
 * E01 execution binding domain: the server-derived principal and the immutable
 * execution contract of a run. Lean contract: docs/plans/2026-09-19-e01-contract.md.
 *
 * Invariants:
 * - the principal is always derived from an authenticated server context
 *   (HTTP session, WS upgrade arbitration) or the documented trusted-local
 *   profile — never from client body fields;
 * - a binding is immutable: any semantic change produces a new bindingId and
 *   closureDigest; persisted rows are never rewritten. Inputs are deep-copied
 *   at construction so later caller-side mutation can never drift an accepted
 *   binding (readonly TS types alone do not guarantee this);
 * - credentials never enter a binding (model holds route/provider semantics
 *   only; the sealed credentialRef is deliberately excluded so pure key
 *   rotation keeps working — decryption happens at the call boundary).
 */

export const BINDING_SCHEMA_VERSION = 'execution-binding/v1';
export const BINDING_COMPILER_VERSION = 'execution-binding-compiler/v1';
export const GRAPH_BINDING_SCHEMA_VERSION = 'execution-binding/v2';
export const GRAPH_BINDING_COMPILER_VERSION = 'execution-binding-compiler/v2';

export const PRINCIPAL_SOURCES: readonly PrincipalSource[] = [
  'peer-device',
  'http-device',
  'http-session',
  'ws-session',
  'trusted-local',
  'channel',
  'http-api-key',
  'acp-host-grant',
  'acp-stdio',
  'automation'
];

const MACHINE_PRINCIPAL_SOURCES: readonly MachinePrincipalSource[] = [
  'http-api-key',
  'acp-host-grant'
];

const isMachinePrincipalSource = (value: PrincipalSource): value is MachinePrincipalSource =>
  MACHINE_PRINCIPAL_SOURCES.includes(value as MachinePrincipalSource);

// ---------------------------------------------------------------------------
// C3 machine-principal minting (server-private; the wire never carries these)
// ---------------------------------------------------------------------------

/** Typed mint failure — the API edge maps this to its 401/403 family. */
export class MachinePrincipalError extends Error {
  constructor(
    readonly code: 'machine_principal_invalid',
    message: string
  ) {
    super(message);
    this.name = 'MachinePrincipalError';
  }
}

const assertScopeArray = (value: readonly string[], field: string): void => {
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 512)
      throw new MachinePrincipalError(
        'machine_principal_invalid',
        `machine principal: ${field} entries must be strings of 1..512 characters`
      );
  }
};

const scopeCeilingOf = (ceiling: ServiceScopeCeiling, origin: string): ServiceScopeCeiling => {
  const copy = {
    scopes: [...ceiling.scopes],
    endpointScope: [...ceiling.endpointScope],
    modelScope: [...ceiling.modelScope],
    workspaceScope: [...ceiling.workspaceScope],
    ipAllowlist: [...ceiling.ipAllowlist]
  };
  for (const field of Object.keys(copy) as (keyof ServiceScopeCeiling)[])
    assertScopeArray(copy[field], `${origin}.${field}`);
  return copy;
};

/**
 * The structural facts a verified machine credential carries (P01c C5's
 * `MachineCredential` from apps/api/src/protocol-authentication.ts satisfies
 * this shape as-is — the binding domain must not import the app, so the port
 * is structural like every other authority dependency).
 */
export interface MachineCredentialFacts {
  readonly subjectKind: 'service';
  readonly subjectId: string;
  readonly tenantId: string;
  readonly credentialId: string;
  readonly authenticationMethod: MachinePrincipalSource;
  readonly credentialScopes: Record<string, unknown>;
  readonly account: {
    readonly id: string;
    readonly status: string;
  } & ServiceScopeCeiling;
}

/**
 * C3 mint: a VERIFIED machine credential (gateway bearer key or host grant)
 * becomes the execution principal of a service subject. The caller is the
 * authenticated server edge; the facts are cross-checked here anyway because
 * provenance is a sealed fact, not a courtesy copy:
 * - the credential must be bound to the account it presents (account.id ===
 *   subjectId) and that account must be active AT MINT (the authority already
 *   re-read it; minting re-checks rather than trusting);
 * - the credential's tenant must equal the target scope's tenant;
 * - a recorded workspaceScope must still contain the target workspace
 *   (empty = unrestricted, the legacy semantics);
 * - delegatedBy is null BY SEMANTICS: the subject is the account itself, and
 *   the account owner is attribution only — delegation is never fabricated
 *   from ownership or process facts (P01c §4 provenance rules).
 */
export function principalOfMachineCredential(
  credential: MachineCredentialFacts,
  scope: { readonly tenantId: string; readonly workspaceId: string }
): ExecutionPrincipal {
  if (credential.subjectKind !== 'service')
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'machine credentials authorize service subjects only'
    );
  if (credential.account.id !== credential.subjectId)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the credential is not bound to the service account it presents'
    );
  if (credential.account.status !== 'active')
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the credential is bound to an inactive service account'
    );
  if (credential.tenantId !== scope.tenantId)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the credential tenant does not match the target scope'
    );
  if (typeof credential.credentialId !== 'string' || credential.credentialId.length < 1)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the credential carries no non-secret credential reference'
    );
  const ceiling = scopeCeilingOf(credential.account, 'credential.account');
  if (ceiling.workspaceScope.length > 0 && !ceiling.workspaceScope.includes(scope.workspaceId))
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      `the service account's workspace scope does not include workspace ${scope.workspaceId}`
    );
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    subject: { kind: 'service', id: credential.subjectId },
    source: credential.authenticationMethod,
    delegatedBy: null,
    machine: {
      credentialRef: credential.credentialId,
      method: credential.authenticationMethod,
      scopeCeiling: ceiling
    }
  };
}

/**
 * C3 mint for the ACP host channel: a bootstrap host admission that already
 * vouched for its subject (the ACP host validates its own admission handle —
 * that validation is P25c's, not the runtime's). The grant reference and the
 * accepted scope ceiling (when the subject is a service account) are sealed
 * so dispatch revalidation can refuse on revocation/narrowing exactly like a
 * gateway-key principal.
 */
export function principalOfAcpHostGrant(
  grant: {
    readonly subject: PrincipalSubject;
    readonly tenantId: string;
    readonly grantRef: string;
    readonly scopeCeiling: ServiceScopeCeiling | null;
  },
  scope: { readonly tenantId: string; readonly workspaceId: string }
): ExecutionPrincipal {
  if (grant.tenantId !== scope.tenantId)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the host grant tenant does not match the target scope'
    );
  if (typeof grant.grantRef !== 'string' || grant.grantRef.length < 1)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'the host admission carries no non-secret grant reference'
    );
  if (grant.subject.kind === 'user' && grant.scopeCeiling !== null)
    throw new MachinePrincipalError(
      'machine_principal_invalid',
      'user subjects carry no service-account scope ceiling'
    );
  const ceiling =
    grant.scopeCeiling === null ? null : scopeCeilingOf(grant.scopeCeiling, 'grant.scopeCeiling');
  if (ceiling !== null && ceiling.workspaceScope.length > 0) {
    if (!ceiling.workspaceScope.includes(scope.workspaceId))
      throw new MachinePrincipalError(
        'machine_principal_invalid',
        `the granted workspace scope does not include workspace ${scope.workspaceId}`
      );
  }
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    subject: { kind: grant.subject.kind, id: grant.subject.id },
    source: 'acp-host-grant',
    delegatedBy: null,
    machine: {
      credentialRef: grant.grantRef,
      method: 'acp-host-grant',
      scopeCeiling: ceiling
    }
  };
}

/** Agent pin facts proven from agent_installations → release → revision → candidate/decision. */
export interface BoundAgentDebug {
  readonly agentId: string;
  readonly snapshotId: string;
  readonly behaviorDigest: string;
}

export interface BoundAgent {
  readonly capabilityPolicy?: 'session';
  /** Present only for an actual admitted App Store installation revision. */
  readonly storeInstallation?: {
    readonly installationRevisionId: string;
    readonly itemId: string;
    readonly versionId: string;
    readonly artifactDigest: string;
  };
  readonly agentId: string;
  readonly installationId: string;
  /** Installation CAS version at resolution time (P12 installation generation). */
  readonly installationVersion: number;
  readonly releaseId: string;
  readonly revisionId: string;
  readonly revisionDigest: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly behaviorDigest: string;
  /** The specific approving decision the revision was minted from. */
  readonly decisionId: string;
  readonly compilerVersion: string;
}

/** Original installed source references only; permission and current lifecycle
 * remain with their owning application/installation authorities. */
export interface BoundApplicationSource {
  readonly installationId: string;
  readonly itemId: string;
  readonly revisionId: string;
  readonly versionId: string;
  readonly artifactDigest: string;
}

export function assertBoundApplicationSources(sources: readonly BoundApplicationSource[]): void {
  if (!Array.isArray(sources) || sources.length > 128)
    throw new Error('execution binding: invalid application sources');
  const seen = new Set<string>();
  const keys = ['installationId', 'itemId', 'revisionId', 'versionId'] as const;
  for (const source of sources) {
    if (
      !source ||
      typeof source !== 'object' ||
      Array.isArray(source) ||
      Object.keys(source).length !== 5 ||
      Object.keys(source).some((key) => ![...keys, 'artifactDigest'].includes(key))
    )
      throw new Error('execution binding: invalid application source fields');
    for (const key of keys)
      if (!isEntityId(source[key]))
        throw new Error(`execution binding: application source ${key} must be a UUID v7`);
    assertDigest(source.artifactDigest, 'application source artifactDigest');
    if (seen.has(source.installationId))
      throw new Error('execution binding: duplicate application source installation');
    seen.add(source.installationId);
  }
}

export interface BoundTool {
  /** Installed contribution supplying a trusted host capability. */
  readonly component?: import('@keeco/contracts').PluginComponentBinding;
  /** A canonical application may select the existing native agent capability.
   * This is a server-resolved adapter identity, not a second executor. */
  readonly applicationAgent?: import('@keeco/contracts').ExternalAgentProvider;
  /** Canonical app capability selected from a prepared installation. This is
   * never projected into the retired plugin installation record. */
  readonly application?: AppInvocationCapabilityReference;
  readonly applicationDisplay?: AppCapabilityDisplay;
  /** Absent on historical bindings. An explicit empty array seals no sources;
   * a later installation must not silently expand an accepted task. */
  readonly applicationSources?: readonly BoundApplicationSource[];
  /** User's session-level plugin grant, independent of an Agent publication. */
  readonly sessionPluginProduct?: import('@keeco/contracts').SessionPluginProduct;
  readonly sessionPlugin?: import('@keeco/contracts').SessionPluginSelection;
  /** Host-admitted tool from an automatic catalog selection. Omitted on explicit selections. */
  readonly automaticSessionPlugin?: true;
  /** Actual Cordis plugin supplying a session-local adapter. Protocol identity,
   * not a fabricated installation entity; the capability remains a tool pin. */
  readonly cordis?: {
    readonly sourceNamespace: string;
    readonly packageKey: string;
    readonly version: string;
    readonly selectionOperations: readonly string[];
  };
  /** Presentation captured at binding time, never resolved from a newer tool registration. */
  readonly display?: AssetLocalization & {
    readonly provider: import('@keeco/contracts').AssetText;
    readonly operation: import('@keeco/contracts').AssetText;
  };
  /** The activity the tool's owner declared for it, captured with the display. */
  readonly activity?: import('@keeco/contracts').SessionActivity['action'];
  readonly sessionRole?: import('@keeco/contracts').SessionToolRole;
  readonly operationActivities?: Readonly<
    Record<string, import('@keeco/contracts').SessionActivityAction>
  >;
  readonly capability: string;
  /** Registry version recorded at resolution; 'unresolved' when undeclared. */
  readonly capabilityVersion: string;
  /** P10 plugin backing this capability; null = built-in trusted capability. */
  readonly plugin: BoundPlugin | null;
  /** Plugin operations the run may perform; skills never widen this set. */
  readonly operations: readonly string[];
  /**
   * B03: the live executor registry's epoch at seal time. Pinned dispatch
   * resolves the exact instance; absence (historical bindings) dispatches
   * against the current registration.
   */
  readonly executorEpoch?: number;
  /** B03: digest over the capability's model-facing input schema. */
  readonly schemaDigest?: string;
  /** B03: publication identity of the harness generation backing the plugin. */
  readonly publicationId?: string;
  /**
   * T4 workflow sub-task pin backing this capability (workflow.task); a
   * workflow-backed tool never carries plugin facts. Absent on historical
   * bindings, so the closure digest stays stable.
   */
  readonly workflow?: BoundWorkflowTask;
  /**
   * T6 connector authorization pin backing this capability
   * (`connector.<connectorId>.<operationId>`); a connector tool never carries
   * plugin or workflow facts. Presence facts ONLY — the credential stays in
   * the credential seam and is re-authorized live at dispatch. Absent on
   * historical bindings, so the closure digest stays stable.
   */
  readonly connector?: BoundConnectorTool;
}

/**
 * Skill pin. Every digest has ONE documented source in the skills domain:
 * - revisionSourceDigest: SkillRevisionRecord.sourceDigest (source material);
 * - manifestDigest: SkillRevisionRecord.manifestDigest (canonical manifest,
 *   which for v2 Merkle-covers every asset digest);
 * - entryContentDigest: sha256 of the v1 instructionTemplate bytes, or of the
 *   v2 SKILL.md asset bytes read from artifacts — the entry document only,
 *   NOT the full closure.
 */
export interface BoundApplicationInstruction {
  readonly application: AppInvocationCapabilityReference;
  readonly artifactDigest: string;
  readonly entry: string;
  readonly entryDigest: string;
}

export interface BoundSkill extends AssetLocalization {
  /** Absent on historical/domain-only pins; never inferred from revision identity. */
  readonly storeInstallation?: {
    readonly installationId: string;
    readonly installationRevisionId: string;
    readonly itemId: string;
    readonly versionId: string;
    readonly artifactDigest: string;
    readonly publicationDigest: string;
  };
  readonly skillId: string;
  readonly revisionId: string;
  readonly revisionSourceDigest: string;
  readonly manifestDigest: string | null;
  readonly entryContentDigest: string | null;
}

/**
 * T4 workflow sub-task pin (§5.1.3 接纳时固定工作流配置). The shape is
 * exactly the workflow runtime's production admission result, so the sealed
 * pin and the execution row can never disagree. Optional on BoundTool: its
 * absence preserves historical closure digests.
 */
export interface BoundWorkflowTask {
  readonly workflowId: string;
  readonly runtimeRevisionId: string;
  readonly runtimeRevisionDigest: string;
  readonly workflowPlanDigest: string;
}

/**
 * T6 connector authorization pin (§6.4 连接器授权引用). Exactly the
 * authorization facts the credential seam returned at admission — references
 * and consent bounds, never credential material (tokens live only in the
 * credential seam; the agent spec and this pin both stay credential-free).
 * Optional on BoundTool: its absence preserves historical closure digests.
 */
export interface BoundConnectorTool {
  /** Original admitted installation revision; never resolved again from a mutable installation head. */
  readonly storeBinding?: {
    readonly installationId: string;
    readonly itemId: string;
    readonly revisionId: string;
    readonly versionId: string;
    readonly artifactDigest: string;
  };
  readonly connectorId: string;
  /**
   * 已建立连接的引用（UUID v7）。新模型“未绑定”引脚（2026-10-30 设计
   * §7.4.1：工具在会话目录可见、连接在派发时解析）为 null，此时
   * `unbound` 必须为 true。
   */
  readonly connectionId: string | null;
  readonly ownerAccountId: string | null;
  readonly ownerId?: string;
  readonly visibility: 'personal' | 'organization';
  readonly accountLabel: string | null;
  readonly grantedOperations: readonly string[];
  /** 新模型未绑定引脚：派发经统一授权端口逐次解析连接（§4.4）。 */
  readonly unbound?: true;
}

export interface TargetRequirements {
  readonly networkPolicy: string | null;
  readonly deploymentTarget: string | null;
  readonly sandboxProvider: string | null;
}

const legacySessionPresetIds = [
  'standard',
  'code-review',
  'development',
  'web-development'
] as const;

const sessionGuidanceVersions = [1, 2, 3, 4, 5] as const;
export type SessionGuidanceVersion = (typeof sessionGuidanceVersions)[number];

/** Whether the Run writes tools and history in the form that providers can cache across turns. */
export const keepsToolList = (
  binding: Pick<ExecutionBinding, 'sessionGuidanceVersion'> | null | undefined
): boolean => binding?.sessionGuidanceVersion === 5;

export interface ExecutionBinding {
  /** Omission preserves the original instructions and pre-dispatch feedback.
   * Version 1 keeps those instructions with the current tool checks. Version 5 also
   * keeps one tool list for the session and repeats earlier turns as they were sent. */
  readonly sessionGuidanceVersion?: SessionGuidanceVersion;
  readonly sessionContinuityVersion?: 1;
  /** Historical runs retain these sealed facts for continuation and replay. */
  readonly sessionPreset?: {
    readonly id: (typeof legacySessionPresetIds)[number];
    readonly revision: string;
    readonly initialTools: readonly string[];
    readonly instruction?: string;
  };
  /** A human choice narrowed to one native operation at an existing SessionGoal revision. */
  readonly goalOperation?: {
    goalId: string;
    decisionRevision: number;
    capability: string;
    argumentsDigest: string;
    arguments?: Readonly<Record<string, unknown>>;
  };
  readonly schemaVersion: typeof BINDING_SCHEMA_VERSION | typeof GRAPH_BINDING_SCHEMA_VERSION;
  readonly bindingId: string;
  readonly createdAt: string;
  readonly principal: ExecutionPrincipal;
  readonly agent: BoundAgent | null;
  /** Isolated authoring snapshot; never an installation or publication. */
  readonly agentDebug?: BoundAgentDebug;
  readonly model: BoundModel | null;
  /** Added only for graph executions; omission preserves historical digests. */
  readonly graph?: BoundGraph;
  readonly tools: readonly BoundTool[];
  /** Ordinary conversations keep an immutable plugin context for discovery.
   * Installed contributions are authorized only when their capability is used. */
  readonly onDemandPluginContext?: true | undefined;
  /** Cordis composition is independent of its optional model-facing tools. */
  readonly pluginComposition?: readonly BoundSessionPlugin[];
  /** Host-admitted options for bounded local delegation. Old Runs have no candidates. */
  /** Fresh ordinary conversation, allowed to discover skills in its authorized working directory. */
  readonly workspaceSkillDiscovery?: true | undefined;
  readonly catalogCandidates?: readonly { kind: 'skill' | 'agent'; id: string; digest: string }[];
  /** This child may use only its task and verified instructions. */
  readonly catalogConsultation?: true;
  readonly skills: readonly BoundSkill[];
  /** App-owned instruction bytes, separate from executable tool capabilities. */
  readonly applicationInstructions?: readonly BoundApplicationInstruction[];
  readonly budget: RunBudget;
  readonly targetRequirements: TargetRequirements;
  readonly compilerVersion: string;
  readonly closureDigest: string;
}

/** An installed Agent publication owns its capabilities unless it works with the Session's own. */
export function inheritsSessionCapabilities(binding: Pick<ExecutionBinding, 'agent'>): boolean {
  return !binding.agent || binding.agent.capabilityPolicy === 'session';
}

/** Both installed Agents and native application sources retain their original owners. */
export function requiresBindingCommitGuard(
  binding: ExecutionBinding | null | undefined,
  capabilityId?: string
): boolean {
  return (
    !!binding &&
    (!!binding.agent?.storeInstallation ||
      !!binding.applicationInstructions?.length ||
      binding.tools.some(
        (tool) =>
          ((tool.applicationSources !== undefined || tool.application !== undefined) &&
            (capabilityId === undefined || tool.capability === capabilityId)) ||
          (tool.automaticSessionPlugin === true && tool.capability === capabilityId)
      ))
  );
}

export interface BoundSessionPlugin {
  /** Mount this catalog candidate only when its tools are requested. */
  readonly onDemand?: true;
  readonly sessionPluginProduct?: import('@keeco/contracts').SessionPluginProduct;
  /** Installed modules retain an exact generation reference; credentials and
   * installation configuration stay with that trusted runtime. */
  readonly native?: {
    readonly installationId: string;
    readonly generationId: string;
    readonly entryId: string;
  };
  readonly selection: import('@keeco/contracts').SessionPluginSelection;
  readonly version: string;
  readonly entry: { readonly id: string; readonly name: string; readonly config?: unknown };
  readonly provide: readonly string[];
  readonly inject: readonly string[];
}

export function isOnDemandSessionTool(
  tool: BoundTool,
  composition: ExecutionBinding['pluginComposition']
): boolean {
  if (tool.automaticSessionPlugin) return true;
  if (!tool.sessionPlugin || !composition?.length) return false;
  const key = sessionPluginSelectionKey(tool.sessionPlugin);
  return composition.some(
    (entry) => entry.onDemand && sessionPluginSelectionKey(entry.selection) === key
  );
}

/**
 * ONE vocabulary across both admission gates. The drift reasons appear at
 * submission too, not just dispatch: an inherited binding (retry/resume/
 * recovery/branch rebuild) whose sealed facts no longer match the authority —
 * a moved route with the same model id, a corrupted closure digest, or an
 * installation that was re-pinned to a different release — is refused with the
 * same name instead of being re-resolved into a silently different request.
 */
export type SubmissionRefusal =
  | 'principal_missing'
  | 'missing_service'
  | 'unknown_capability'
  | 'account_disabled'
  | 'release_revoked'
  | 'installation_uninstalled'
  | 'agent_pin_drift'
  | 'agent_selection_unauthorized'
  | 'model_unavailable'
  | 'model_not_authorized'
  | 'model_parameters_invalid'
  | 'model_parameter_profile_drift'
  | 'model_route_drift'
  | 'plugin_operation_revoked'
  | 'skill_revoked'
  | 'skill_bytes_missing'
  /** Session input skill selection cannot apply: the run's skill surface is
   *  owned elsewhere (installed-agent publication) or the selection itself
   *  is not sealable. */
  | 'skill_selection_unauthorized'
  /** The skill manifest requires a plugin that is not enabled. */
  | 'skill_plugin_unavailable'
  | 'graph_semantics_unsupported'
  | 'binding_digest_drift'
  // E01 H1 — trusted multi-turn history admission (same vocabulary at submit
  // and at every later revalidation; a history anomaly never silently
  // succeeds as an empty-history run).
  | 'history_unavailable'
  | 'history_invalid'
  | 'history_access_denied'
  | 'history_drift'
  // E01 round-9 (C3) — machine-authorization revalidation: the accepted
  // credential was revoked, or the service account's CURRENT scope no longer
  // covers the ceiling accepted at submission. Not-yet-started calls refuse;
  // history and settled side effects stay in the ledger.
  | 'credential_revoked'
  | 'account_scope_narrowed'
  // T6 — connector authorization: the selected external-account authorization
  // is unknown, revoked, expired, not usable by this principal (personal =
  // owner only), or does not grant the requested operations. The same name
  // answers at admission and at every dispatch revalidation, so a revoked
  // account can never ride a previously sealed binding.
  | 'connector_unauthorized';

export type DispatchRefusal = SubmissionRefusal | 'missing_binding';

export type SubmissionResolution =
  | { readonly ok: true; readonly binding: ExecutionBinding }
  | { readonly ok: false; readonly reason: SubmissionRefusal; readonly message: string };

export type DispatchRevalidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DispatchRefusal; readonly message: string };

/**
 * Field validation reuses each field's REAL domain schema — never a new,
 * narrower rule of the binding's own. Two classes:
 *
 * 1. Row ids are system-minted (`agt_`/`ins_`/`rel_`/`rev_`/`cnd_`/`dec_`,
 *    `skl_`/`srev_`, catalog `randomUUID()` rows, `pi_<uuid>` installs):
 *    bounded [A-Za-z0-9_-], no dots or slashes.
 * 2. Opaque identifiers carry their owning domain's exact bound (opaque
 *    strings — charset rules would REJECT legal values, e.g. tenantId
 *    'local' or model alias 'org/model.v1:variant'):
 *    - tenantId/workspaceId: contracts resourceIdsSchema (1..128), the same
 *      schema the wire and config (packages/config runtime: 1..128) enforce;
 *    - subject id: identity-minted user id or config workerId (1..200);
 *    - model identifier: model-gateway modelId/legacyModelIds (1..256);
 *    - capability id: contracts capabilitySchema/runSubmit tools (1..120);
 *    - plugin packageKey (1..256) / packageVersion (1..128, 'latest'
 *      forbidden; standard packages use `content:sha256:<64 hex>` labels).
 */
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function assertRowId(value: string, field: string): void {
  if (!ROW_ID.test(value)) throw new Error(`execution binding: ${field} malformed row id`);
}

/** Opaque bounded string; min/max come from the owning domain (see above). */
function assertOpaqueString(
  value: unknown,
  field: string,
  min: number,
  max: number
): asserts value is string {
  if (typeof value !== 'string' || value.length < min || value.length > max)
    throw new Error(
      `execution binding: ${field} must be a string of ${min}..${max} characters (domain rule)`
    );
}

export function accountProofForPrincipal(
  value: unknown,
  kind: PrincipalSubject['kind'],
  source: PrincipalSource
): ExecutionPrincipal['accountAuthentication'] {
  if (value === undefined) {
    if (source === 'http-device')
      throw new Error('execution binding: device resource proof required');
    return undefined;
  }
  if (
    kind !== 'user' ||
    !value ||
    typeof value !== 'object' ||
    !('accountId' in value) ||
    !('kind' in value)
  )
    throw new Error('execution binding: invalid account authentication provenance');
  const { accountId } = value;
  assertOpaqueString(accountId, 'account.accountId', 1, 200);
  if (
    value.kind === 'account-session' &&
    ['http-session', 'ws-session', 'automation', 'peer-device'].includes(source) &&
    'sessionId' in value
  ) {
    const { sessionId } = value;
    assertOpaqueString(sessionId, 'account.sessionId', 1, 200);
    return { kind: value.kind, accountId, sessionId };
  }
  if (
    value.kind === 'device-resource' &&
    ['http-device', 'peer-device'].includes(source) &&
    'deviceId' in value &&
    'generation' in value
  ) {
    const { deviceId, generation } = value;
    assertOpaqueString(deviceId, 'account.deviceId', 1, 200);
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)
      throw new Error('execution binding: invalid device credential generation');
    return { kind: value.kind, accountId, deviceId, generation };
  }
  throw new Error('execution binding: invalid account authentication provenance');
}

function assertDigest(value: string, field: string): void {
  if (!DIGEST.test(value)) throw new Error(`execution binding: ${field} must be sha256:<64 hex>`);
}

/** Object keys in a fixed order, so the text survives a store that sorts them. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

/** Stable evidence for JSON values: object key order is not part of their meaning. */
export function executionValueDigest(value: unknown): string {
  return `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(stableStringify(value))}`;
}

export interface SessionCatalogDelegate {
  kind: 'agent' | 'skill';
  id: string;
  name?: string;
  description?: string;
  keywords?: readonly string[];
}

/** Only immutable installation facts define a target. Changing its display text does not invalidate a grant. */
export function catalogDelegateDigest<T extends SessionCatalogDelegate>(target: T): string {
  const { name: _name, description: _description, keywords: _keywords, ...pin } = target;
  return executionValueDigest(pin);
}

export function bindingClosureDigest(binding: Omit<ExecutionBinding, 'closureDigest'>): string {
  return executionValueDigest(binding);
}

export function newBindingId(): string {
  return newEntityId();
}

export function matchesGoalOperationTool(capability: string, tool?: BoundTool): boolean {
  return (
    Object.hasOwn(goalOperationVersions, capability) &&
    tool?.capability === capability &&
    tool.capabilityVersion === goalOperationVersions[capability] &&
    tool.plugin === null &&
    !tool.application &&
    !tool.sessionPlugin &&
    !tool.cordis &&
    !tool.connector &&
    !tool.workflow
  );
}

function validGoalOperation(
  source: Omit<ExecutionBinding, 'schemaVersion' | 'bindingId' | 'createdAt' | 'closureDigest'>
): boolean {
  const pin = source.goalOperation;
  if (pin === undefined) return true;
  return (
    !!pin &&
    isEntityId(pin.goalId) &&
    Number.isSafeInteger(pin.decisionRevision) &&
    pin.decisionRevision > 0 &&
    /^sha256:[a-f0-9]{64}$/.test(pin.argumentsDigest) &&
    (pin.arguments === undefined ||
      (!!pin.arguments &&
        typeof pin.arguments === 'object' &&
        !Array.isArray(pin.arguments) &&
        executionValueDigest(pin.arguments) === pin.argumentsDigest)) &&
    source.principal.subject.kind === 'user' &&
    source.tools.length === 1 &&
    matchesGoalOperationTool(pin.capability, source.tools[0]) &&
    !source.graph &&
    !source.agent &&
    !source.agentDebug &&
    !source.skills.length &&
    !source.applicationInstructions?.length &&
    !source.pluginComposition?.length
  );
}

/**
 * Builds an immutable binding: deep-copies the caller's input (an accepted
 * binding must never alias mutable caller state), validates every field by
 * its domain rule, then seals it with the closure digest over the canonical
 * semantic content. Throws on malformed input — resolvers translate their own
 * typed failures before this point.
 */
export function buildExecutionBinding(
  input: Omit<ExecutionBinding, 'schemaVersion' | 'bindingId' | 'createdAt' | 'closureDigest'> & {
    readonly bindingId?: string;
    readonly createdAt?: string;
  }
): ExecutionBinding {
  // Deep copy first: validation and sealing must observe a private snapshot.
  const source = structuredClone(input as object) as typeof input;
  const inheritsSession = inheritsSessionCapabilities(source);
  if (
    source.sessionGuidanceVersion !== undefined &&
    !sessionGuidanceVersions.includes(source.sessionGuidanceVersion)
  )
    throw new Error('invalid_session_guidance_version');
  if (
    source.sessionContinuityVersion !== undefined &&
    (source.sessionContinuityVersion !== 1 || !inheritsSession)
  )
    throw new Error('invalid_session_continuity_version');
  if (
    source.onDemandPluginContext !== undefined &&
    (source.onDemandPluginContext !== true ||
      !inheritsSession ||
      source.agent?.storeInstallation ||
      source.agentDebug ||
      source.graph ||
      source.catalogConsultation ||
      source.principal.delegatedBy ||
      source.principal.subject.kind !== 'user' ||
      !source.tools.some((tool) => tool.capability === 'tools.load'))
  )
    throw new Error('invalid_on_demand_plugin_context');
  if (
    source.catalogConsultation &&
    (!source.model ||
      source.graph ||
      source.tools.length ||
      source.pluginComposition?.length ||
      source.workspaceSkillDiscovery ||
      source.catalogCandidates?.length ||
      source.applicationInstructions?.length)
  )
    throw new Error('invalid_catalog_consultation_binding');
  if (source.applicationInstructions !== undefined) {
    if (
      !Array.isArray(source.applicationInstructions) ||
      source.applicationInstructions.length > 128
    )
      throw new Error('execution binding: invalid application instructions');
    const seen = new Set<string>();
    for (const instruction of source.applicationInstructions) {
      const reference = appInvocationReferenceSchema.parse(instruction.application);
      if (reference.kind !== 'invocation' || seen.has(reference.capabilityId))
        throw new Error('execution binding: invalid application instruction identity');
      seen.add(reference.capabilityId);
      appPackagePathSchema.parse(instruction.entry);
      assertDigest(instruction.artifactDigest, 'application instruction artifactDigest');
      assertDigest(instruction.entryDigest, 'application instruction entryDigest');
    }
  }
  const principal = source.principal;
  // Exact reuse of the contracts schema objects — the same bounds the wire
  // contract and the runtime config ('local'/'default' defaults) live by.
  resourceIdsSchema.shape.tenantId.parse(principal.tenantId);
  resourceIdsSchema.shape.workspaceId.parse(principal.workspaceId);
  assertOpaqueString(principal.subject.id, 'principal.subject.id', 1, 200);
  // E01 round-9: the source is part of the frozen vocabulary, at BOTH
  // the principal and its (optional) delegation level.
  if (!PRINCIPAL_SOURCES.includes(principal.source))
    throw new Error(
      `execution binding: principal.source ${String(principal.source)} is not in the frozen provenance vocabulary`
    );
  if (principal.source === 'peer-device') {
    const peer = principal.peerAccess;
    if (
      principal.subject.kind !== 'user' ||
      principal.machine ||
      !peer ||
      ![peer.pairingId, peer.grantId, peer.deviceId, peer.sessionId].every(isEntityId) ||
      !Number.isSafeInteger(peer.revision) ||
      peer.revision < 1
    )
      throw new Error('execution binding: peer device authorization evidence required');
  }
  if (principal.delegatedBy !== null) {
    if (!PRINCIPAL_SOURCES.includes(principal.delegatedBy.source))
      throw new Error(
        `execution binding: principal.delegatedBy.source ${String(principal.delegatedBy.source)} is not in the frozen provenance vocabulary`
      );
    assertOpaqueString(
      principal.delegatedBy.subject.id,
      'principal.delegatedBy.subject.id',
      1,
      200
    );
  }
  if (principal.localOwnerAuthentication) {
    const local = principal.localOwnerAuthentication;
    if (
      principal.subject.kind !== 'user' ||
      principal.machine ||
      principal.delegatedBy ||
      principal.accountAuthentication ||
      local.kind !== 'local-owner' ||
      !['trusted-local', 'automation', 'peer-device'].includes(principal.source) ||
      !isEntityId(local.ownerId) ||
      !isEntityId(local.deviceId) ||
      local.proof?.kind !== 'loopback' ||
      !['loopback', 'trusted-host'].includes(local.proof.channel) ||
      !Number.isFinite(Date.parse(local.proof.verifiedAt))
    )
      throw new Error('execution binding: invalid local owner authentication provenance');
  }
  if (principal.accountAuthentication && (principal.machine || principal.delegatedBy))
    throw new Error('execution binding: invalid account authentication provenance');
  accountProofForPrincipal(
    principal.accountAuthentication,
    principal.subject.kind,
    principal.source
  );
  // Machine provenance consistency: a machine-channel principal MUST
  // carry its non-secret authorization facts (source alone would dodge
  // credential/scope revalidation), they must name the SAME channel, and
  // only service subjects carry them. Legacy rows (no machine key) and user
  // principals stay valid — the field is absent, so their digests are stable.
  const machine = principal.machine ?? null;
  if (machine !== null) {
    if (!isMachinePrincipalSource(principal.source))
      throw new Error(
        'execution binding: principal.machine requires a machine-channel principal.source'
      );
    if (principal.subject.kind !== 'service')
      throw new Error('execution binding: principal.machine requires a service subject');
    if (machine.method !== principal.source)
      throw new Error(
        'execution binding: principal.machine.method must equal the principal source channel'
      );
    assertOpaqueString(machine.credentialRef, 'principal.machine.credentialRef', 1, 128);
    if (machine.scopeCeiling !== null)
      scopeCeilingOf(machine.scopeCeiling, 'principal.machine.scopeCeiling');
  } else if (isMachinePrincipalSource(principal.source)) {
    throw new Error(
      `execution binding: principal.source ${principal.source} requires sealed machine authorization facts`
    );
  }
  if (source.agent !== null) {
    const agent = source.agent;
    assertRowId(agent.agentId, 'agent.agentId');
    assertRowId(agent.installationId, 'agent.installationId');
    if (!Number.isInteger(agent.installationVersion) || agent.installationVersion < 1)
      throw new Error('execution binding: agent.installationVersion must be a positive integer');
    assertRowId(agent.releaseId, 'agent.releaseId');
    assertRowId(agent.revisionId, 'agent.revisionId');
    assertRowId(agent.candidateId, 'agent.candidateId');
    assertRowId(agent.decisionId, 'agent.decisionId');
    for (const field of ['revisionDigest', 'candidateDigest', 'behaviorDigest'] as const)
      assertDigest(agent[field], `agent.${field}`);
    if (
      agent.capabilityPolicy !== undefined &&
      (agent.capabilityPolicy !== 'session' || agent.storeInstallation || source.graph)
    )
      throw new Error('execution binding: invalid agent capability policy');
    if (agent.storeInstallation) {
      if (!isEntityId(agent.installationId))
        throw new Error('execution binding: store Agent installationId must be a UUID v7');
      for (const key of ['installationRevisionId', 'itemId', 'versionId'] as const) {
        if (!isEntityId(agent.storeInstallation[key]))
          throw new Error(`execution binding: agent.storeInstallation.${key} must be a UUID v7`);
      }
      assertDigest(
        agent.storeInstallation.artifactDigest,
        'agent.storeInstallation.artifactDigest'
      );
    }
  }
  const checkModel = (model: BoundModel) => {
    // model-gateway modelId/legacyModelIds rule: opaque 1..256 (path/variant
    // aliases like 'org/model.v1:variant' are legal values).
    assertOpaqueString(model.identifier, 'model.identifier', 1, 256);
    assertRowId(model.providerId, 'model.providerId');
    if (model.modelCatalogId === null && model.routeId === null) {
      if (!model.identifier.includes('/'))
        throw new Error('execution binding: personal provider address required');
    } else {
      if (model.modelCatalogId === null || model.routeId === null)
        throw new Error('execution binding: inconsistent catalog identity');
      assertRowId(model.modelCatalogId, 'model.modelCatalogId');
      assertRowId(model.routeId, 'model.routeId');
    }
    assertDigest(model.semanticDigest, 'model.semanticDigest');
    if (
      model.routing &&
      (model.routing.version !== 1 || !model.modelCatalogId || !model.routing.protocol)
    )
      throw new Error('execution binding: invalid logical model reference');
    if (model.parameterProfileDigest !== undefined)
      assertDigest(model.parameterProfileDigest, 'model.parameterProfileDigest');
    if (model.parameterProfileRevision !== undefined)
      assertOpaqueString(model.parameterProfileRevision, 'model.parameterProfileRevision', 1, 128);
    if (model.parameters !== undefined) {
      modelParameterSelectionsSchema.parse(model.parameters);
      if (!model.parameterProfileDigest || !model.parameterProfileRevision)
        throw new Error('execution binding: model parameters require a profile pin');
    }
    const recomputed = modelSemanticDigest(model);
    if (recomputed !== model.semanticDigest)
      throw new Error('execution binding: model.semanticDigest does not cover the model facts');
  };
  if (source.model !== null) checkModel(source.model);
  if (source.agentDebug) {
    if (source.agent || !source.graph)
      throw new Error('debug snapshot requires an isolated graph binding');
    assertRowId(source.agentDebug.agentId, 'agentDebug.agentId');
    assertRowId(source.agentDebug.snapshotId, 'agentDebug.snapshotId');
    assertDigest(source.agentDebug.behaviorDigest, 'agentDebug.behaviorDigest');
  }
  if (source.graph !== undefined) {
    if (
      (source.graph.fragment
        ? !!source.agent ||
          !!source.agentDebug ||
          !source.tools.length ||
          source.tools.some(
            (tool) => !Object.hasOwn(source.graph!.fragment!.operations ?? {}, tool.capability)
          )
        : !source.agent && !source.agentDebug) ||
      source.model !== null
    )
      throw new Error('execution binding: graph requires an agent and no implicit primary model');
    assertBoundGraph(source.graph, checkModel);
  }
  const seen = new Set<string>();
  for (const tool of source.tools) {
    if (
      tool.automaticSessionPlugin !== undefined &&
      (tool.automaticSessionPlugin !== true ||
        !tool.sessionPlugin ||
        'cordis' in tool.sessionPlugin ||
        !tool.plugin ||
        tool.cordis ||
        !inheritsSession ||
        source.agentDebug ||
        source.graph)
    )
      throw new Error('execution binding: invalid automatic session plugin tool');
    if (tool.application !== undefined) {
      appCapabilityDisplaySchema.parse(tool.applicationDisplay);
      const reference = appInvocationReferenceSchema.parse(tool.application);
      if (tool.applicationAgent !== undefined)
        externalAgentProviderSchema.parse(tool.applicationAgent);
      const expectedCapability = tool.applicationAgent
        ? tool.operations.length === 1 &&
          ['run', 'status', 'reconcile'].some(
            (operation) => tool.capability === `external.${tool.applicationAgent}.${operation}`
          ) &&
          tool.operations[0] === tool.capability
        : tool.capability ===
          `app.${reference.kind === 'invocation' ? reference.capabilityId : ''}`;
      if (reference.kind !== 'invocation' || !expectedCapability)
        throw new Error('execution binding: invalid application capability');
      if (
        tool.plugin !== null ||
        tool.cordis ||
        tool.sessionPlugin ||
        tool.workflow ||
        tool.connector ||
        tool.applicationSources !== undefined
      )
        throw new Error('execution binding: application capability cannot carry another source');
      if (tool.operations.length !== 1 || !tool.schemaDigest)
        throw new Error(
          'execution binding: application capability requires an exact operation and schema'
        );
    }

    if (tool.applicationDisplay !== undefined && tool.application === undefined)
      throw new Error('execution binding: application display requires an application capability');
    if (tool.applicationAgent !== undefined && tool.application === undefined)
      throw new Error('execution binding: application agent requires an application capability');
    if (tool.applicationSources !== undefined)
      assertBoundApplicationSources(tool.applicationSources);
    if (tool.component !== undefined) {
      pluginComponentBindingSchema.parse(tool.component);
      if (tool.application) throw new Error('execution binding: competing plugin sources');
    }
    // contracts capabilitySchema id / runSubmit tools: opaque 1..120
    // ('test.echo', 'test.side-effects' are legal values).
    assertOpaqueString(tool.capability, 'tool.capability', 1, 120);
    if (seen.has(tool.capability))
      throw new Error(`execution binding: duplicate tool ${tool.capability}`);
    seen.add(tool.capability);
    // contracts capabilitySchema version: opaque 1..40 ('unresolved' fits).
    assertOpaqueString(tool.capabilityVersion, 'tool.capabilityVersion', 1, 40);
    if (tool.display !== undefined) {
      assetLocalizationSchema.parse(assetLocalization(tool.display));
      assertOpaqueString(
        localizedAssetField(tool.display, 'provider'),
        'tool.display.provider',
        1,
        200
      );
      assertOpaqueString(
        localizedAssetField(tool.display, 'operation'),
        'tool.display.operation',
        1,
        100
      );
    }
    if (
      tool.activity !== undefined &&
      !sessionActivitySchema.shape.action.safeParse(tool.activity).success
    )
      throw new Error('execution binding: tool.activity must be a known activity');
    if (
      tool.sessionRole !== undefined &&
      !sessionToolRoleSchema.safeParse(tool.sessionRole).success
    )
      throw new Error('execution binding: invalid tool Session role');
    if (
      tool.operationActivities !== undefined &&
      (typeof tool.operationActivities !== 'object' ||
        !tool.operationActivities ||
        Array.isArray(tool.operationActivities) ||
        Object.entries(tool.operationActivities).some(
          ([name, action]) => !name || !sessionActivitySchema.shape.action.safeParse(action).success
        ))
    )
      throw new Error('execution binding: tool.operationActivities must contain known activities');
    // B03 sealed executor facts: epoch is the live registry's snapshot
    // counter (positive integer); digests/ids follow the shared bounds.
    if (tool.executorEpoch !== undefined) {
      if (!Number.isInteger(tool.executorEpoch) || tool.executorEpoch < 1)
        throw new Error('execution binding: tool.executorEpoch must be a positive integer');
    }
    if (tool.schemaDigest !== undefined) assertDigest(tool.schemaDigest, 'tool.schemaDigest');
    if (tool.publicationId !== undefined)
      assertOpaqueString(tool.publicationId, 'tool.publicationId', 1, 128);
    // T4: a workflow sub-task pin and plugin facts are mutually exclusive —
    // the two execution lanes have different dispatch authorities, so a tool
    // can never claim both at once. Pin fields follow the workflow runtime's
    // own row-id and sealed-digest rules.
    if (tool.workflow !== undefined) {
      if (tool.plugin !== null)
        throw new Error('execution binding: tool.workflow cannot carry plugin facts');
      if (tool.connector !== undefined)
        throw new Error('execution binding: tool.workflow cannot carry connector facts');
      assertRowId(tool.workflow.workflowId, 'tool.workflow.workflowId');
      assertRowId(tool.workflow.runtimeRevisionId, 'tool.workflow.runtimeRevisionId');
      assertDigest(tool.workflow.runtimeRevisionDigest, 'tool.workflow.runtimeRevisionDigest');
      assertDigest(tool.workflow.workflowPlanDigest, 'tool.workflow.workflowPlanDigest');
    }
    // T6: a connector pin is likewise exclusive with plugin facts, and the
    // capability MUST live under the pinned connector's namespace with the
    // operation id inside the granted consent set — the pin cannot widen what
    // the authorizing user consented to.
    if (tool.connector !== undefined) {
      const connector = tool.connector;
      if (tool.plugin !== null)
        throw new Error('execution binding: tool.connector cannot carry plugin facts');
      const identifier = /^[a-z][a-z0-9-]*$/;
      if (!identifier.test(connector.connectorId))
        throw new Error(
          'execution binding: tool.connector.connectorId must be a lowercase identifier'
        );
      if (connector.storeBinding !== undefined) {
        if (connector.unbound === true || connector.connectionId === null)
          throw new Error('execution binding: store connector requires an explicit connection');
        for (const key of ['installationId', 'itemId', 'revisionId', 'versionId'] as const)
          if (!isEntityId(connector.storeBinding[key]))
            throw new Error(
              `execution binding: tool.connector.storeBinding.${key} must be a UUID v7`
            );
        assertDigest(
          connector.storeBinding.artifactDigest,
          'tool.connector.storeBinding.artifactDigest'
        );
      }
      if (connector.unbound === true) {
        // 新模型未绑定引脚（§7.4.1）：连接在派发时解析，不在此处引用。
        if (
          connector.connectionId !== null ||
          connector.ownerAccountId !== null ||
          connector.ownerId !== undefined ||
          connector.accountLabel !== null
        )
          throw new Error(
            'execution binding: unbound connector pin must not carry connection references'
          );
      } else {
        if (
          typeof connector.connectionId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            connector.connectionId
          )
        )
          throw new Error('execution binding: tool.connector.connectionId must be a UUID v7');
        if (
          connector.ownerId !== undefined
            ? !isEntityId(connector.ownerId) || connector.ownerAccountId !== null
            : typeof connector.ownerAccountId !== 'string' || !isEntityId(connector.ownerAccountId)
        )
          throw new Error('execution binding: tool.connector.ownerAccountId must be a UUID v7');
        if (typeof connector.accountLabel !== 'string')
          throw new Error('execution binding: tool.connector.accountLabel must be a string');
        assertOpaqueString(connector.accountLabel, 'tool.connector.accountLabel', 1, 200);
      }
      if (connector.visibility !== 'personal' && connector.visibility !== 'organization')
        throw new Error(
          'execution binding: tool.connector.visibility must be personal|organization'
        );
      if (connector.grantedOperations.length === 0)
        throw new Error('execution binding: tool.connector.grantedOperations must not be empty');
      for (const operation of connector.grantedOperations)
        if (!identifier.test(operation))
          throw new Error(
            'execution binding: tool.connector.grantedOperations entries must be lowercase identifiers'
          );
      const prefix = `connector.${connector.connectorId}.`;
      if (!tool.capability.startsWith(prefix))
        throw new Error(`execution binding: connector tool capability must start with ${prefix}`);
      const operationId = tool.capability.slice(prefix.length);
      if (!identifier.test(operationId))
        throw new Error(
          'execution binding: connector tool capability operation segment must be a lowercase identifier'
        );
      if (!connector.grantedOperations.includes(operationId))
        throw new Error(`execution binding: connector pin does not grant operation ${operationId}`);
    }
    if (tool.plugin !== null) {
      assertRowId(tool.plugin.installationId, 'tool.plugin.installationId');
      if (
        !Number.isInteger(tool.plugin.installationControlVersion) ||
        tool.plugin.installationControlVersion < 1
      )
        throw new Error('execution binding: plugin.installationControlVersion must be ≥ 1');
      // plugin-platform packageKey schema: opaque 1..256.
      assertOpaqueString(tool.plugin.packageKey, 'tool.plugin.packageKey', 1, 256);
      // Legacy packages use semver while the standard platform uses a full
      // content-address label (`content:sha256:<64 hex>`), hence the shared
      // binding bound is 128 rather than the legacy domain's 64.
      assertOpaqueString(tool.plugin.packageVersion, 'tool.plugin.packageVersion', 1, 128);
      if (tool.plugin.packageVersion === 'latest')
        throw new Error('execution binding: plugin.packageVersion must be explicit, never latest');
      assertDigest(tool.plugin.packageDigest, 'plugin.packageDigest');
      if (tool.plugin.resolutionDigest !== undefined)
        assertDigest(tool.plugin.resolutionDigest, 'plugin.resolutionDigest');
      const provider = tool.plugin.provider;
      if (provider) {
        assertDigest(
          provider.definitionRevisionDigest,
          'tool.plugin.provider.definitionRevisionDigest'
        );
        assertOpaqueString(
          provider.providerRevisionId,
          'tool.plugin.provider.providerRevisionId',
          1,
          256
        );
        assertDigest(
          provider.providerRevisionDigest,
          'tool.plugin.provider.providerRevisionDigest'
        );
        if (!['platform', 'package', 'skill', 'agent'].includes(provider.kind))
          throw new Error('execution binding: plugin.provider.kind is invalid');
        if (!['builtin', 'http', 'mcp', 'agent'].includes(provider.protocol))
          throw new Error('execution binding: plugin.provider.protocol is invalid');
        assertOpaqueString(provider.sourceId, 'tool.plugin.provider.sourceId', 1, 256);
        assertOpaqueString(
          provider.sourceRevisionId,
          'tool.plugin.provider.sourceRevisionId',
          1,
          256
        );
        assertDigest(provider.sourceRevisionDigest, 'tool.plugin.provider.sourceRevisionDigest');
        assertDigest(provider.interfaceSchemaDigest, 'tool.plugin.provider.interfaceSchemaDigest');
        assertDigest(provider.policyDigest, 'tool.plugin.provider.policyDigest');
      }
    }
  }
  for (const skill of source.skills) {
    if (skill.storeInstallation) {
      const origin = skill.storeInstallation;
      for (const key of [
        'installationId',
        'installationRevisionId',
        'itemId',
        'versionId'
      ] as const)
        if (!isEntityId(origin[key]))
          throw new Error(`execution binding: skill.storeInstallation.${key} must be a UUID v7`);
      assertDigest(origin.artifactDigest, 'skill.storeInstallation.artifactDigest');
      assertDigest(origin.publicationDigest, 'skill.storeInstallation.publicationDigest');
    }
    assertRowId(skill.skillId, 'skill.skillId');
    assertRowId(skill.revisionId, 'skill.revisionId');
    assertDigest(skill.revisionSourceDigest, 'skill.revisionSourceDigest');
    if (skill.manifestDigest !== null) assertDigest(skill.manifestDigest, 'skill.manifestDigest');
    if (skill.entryContentDigest !== null)
      assertDigest(skill.entryContentDigest, 'skill.entryContentDigest');
  }
  const budget = runBudgetSchema.parse(source.budget);
  if (!validGoalOperation(source)) throw new Error('invalid_goal_operation_binding');
  if (source.sessionPreset) {
    if (!legacySessionPresetIds.includes(source.sessionPreset.id))
      throw new Error('invalid_session_preset_id');
    if (source.sessionPreset.instruction !== undefined)
      assertOpaqueString(source.sessionPreset.instruction, 'sessionPreset.instruction', 1, 4096);
    assertDigest(source.sessionPreset.revision, 'sessionPreset.revision');
    if (
      source.sessionPreset.initialTools.some(
        (id) => !source.tools.some((tool) => tool.capability === id)
      )
    )
      throw new Error('invalid_session_preset_tools');
  }
  const base: Omit<ExecutionBinding, 'closureDigest'> = {
    ...(source.sessionGuidanceVersion !== undefined
      ? { sessionGuidanceVersion: source.sessionGuidanceVersion }
      : {}),
    ...(source.sessionContinuityVersion === 1 ? { sessionContinuityVersion: 1 } : {}),
    ...(source.sessionPreset ? { sessionPreset: source.sessionPreset } : {}),
    ...(source.goalOperation ? { goalOperation: source.goalOperation } : {}),
    schemaVersion: source.graph ? GRAPH_BINDING_SCHEMA_VERSION : BINDING_SCHEMA_VERSION,
    bindingId: source.bindingId ?? newBindingId(),
    createdAt: source.createdAt ?? new Date().toISOString(),
    principal,
    agent: source.agent,
    ...(source.agentDebug ? { agentDebug: source.agentDebug } : {}),
    model: source.model,
    ...(source.graph !== undefined ? { graph: source.graph } : {}),
    tools: source.tools,
    ...(source.onDemandPluginContext ? { onDemandPluginContext: true as const } : {}),
    ...(source.pluginComposition !== undefined
      ? { pluginComposition: source.pluginComposition }
      : {}),
    ...(source.workspaceSkillDiscovery ? { workspaceSkillDiscovery: true as const } : {}),
    ...(source.catalogCandidates?.length ? { catalogCandidates: source.catalogCandidates } : {}),
    ...(source.catalogConsultation ? { catalogConsultation: true } : {}),
    skills: source.skills,
    ...(source.applicationInstructions !== undefined
      ? { applicationInstructions: source.applicationInstructions }
      : {}),
    budget,
    targetRequirements: source.targetRequirements,
    compilerVersion: source.graph ? GRAPH_BINDING_COMPILER_VERSION : BINDING_COMPILER_VERSION
  };
  return { ...base, closureDigest: bindingClosureDigest(base) };
}

/** Re-computes the closure digest of a persisted binding to detect drift. */
export function isBindingIntact(binding: ExecutionBinding): boolean {
  if (!validGoalOperation(binding)) return false;
  if (
    binding.sessionContinuityVersion !== undefined &&
    (binding.sessionContinuityVersion !== 1 || !inheritsSessionCapabilities(binding))
  )
    return false;
  if (
    binding.sessionGuidanceVersion !== undefined &&
    !sessionGuidanceVersions.includes(binding.sessionGuidanceVersion)
  )
    return false;
  if (binding.schemaVersion === BINDING_SCHEMA_VERSION) {
    if (Object.hasOwn(binding, 'graph') || binding.agentDebug) return false;
  } else if (binding.schemaVersion === GRAPH_BINDING_SCHEMA_VERSION) {
    if (
      !binding.graph ||
      binding.model !== null ||
      (!binding.agent && !binding.agentDebug && !binding.graph.fragment) ||
      Boolean(binding.agent && binding.agentDebug) ||
      binding.compilerVersion !== GRAPH_BINDING_COMPILER_VERSION
    )
      return false;
  } else return false;
  const { closureDigest, ...rest } = binding;
  return closureDigest === bindingClosureDigest(rest);
}

export function invocationOf(
  claim: {
    run: {
      binding: ExecutionBinding | null;
      id: string;
      tenantId: string;
      workspaceId: string;
      input?: { sessionContext?: { sessionId: string } };
    };
    call: {
      id: string;
      input?: Record<string, unknown>;
      idempotencyKey?: string;
      generation?: number;
    };
    command: { capabilityId: string };
  },
  attempt: { id: string; generation: number }
): InvocationContext {
  const binding = claim.run.binding;
  const model = modelForBoundCall(binding, claim.call, claim.command.capabilityId, claim.run.id);
  const sealedTool = binding?.tools.find((tool) => tool.capability === claim.command.capabilityId);
  return {
    runId: claim.run.id,
    ...(claim.run.input?.sessionContext?.sessionId
      ? { sessionId: claim.run.input.sessionContext.sessionId }
      : {}),
    callId: claim.call.id,
    attemptId: attempt.id,
    generation: attempt.generation,
    bindingDigest: binding?.closureDigest ?? null,
    principal: {
      ...(binding?.principal.accountAuthentication
        ? { accountAuthentication: binding.principal.accountAuthentication }
        : {}),
      tenantId: binding?.principal.tenantId ?? claim.run.tenantId,
      workspaceId: binding?.principal.workspaceId ?? claim.run.workspaceId,
      subjectId: binding?.principal.subject.id ?? 'unbound',
      subjectKind: binding?.principal.subject.kind ?? 'service',
      source: binding?.principal.source ?? 'trusted-local'
    },
    modelIdentifier: model?.identifier ?? null,
    modelCatalogId: model?.modelCatalogId ?? null,
    modelSemanticDigest: model ? modelDispatchDigest(model) : null,
    ...(keepsToolList(binding) ? { keepsToolList: true as const } : {}),
    ...(model?.modelCatalogId
      ? {
          modelRouting: {
            version: 1 as const,
            protocol: model.routing?.protocol ?? model.routeProtocol
          }
        }
      : {}),
    ...(model?.parameterProfileDigest
      ? { modelParameterProfileDigest: model.parameterProfileDigest }
      : {}),
    ...(model?.parameters ? { modelParameters: model.parameters } : {}),
    ...(model?.generationParameters
      ? { modelGenerationParameters: model.generationParameters }
      : {}),
    ...(binding?.agent?.agentId ? { agentId: binding.agent.agentId } : {}),
    agentReleaseId: binding?.agent?.releaseId ?? null,
    // B03: the sealed epoch rides at invocation top level so the pinned
    // dispatch in PluginExecutionTarget resolves it without re-reading the
    // tool fact (and stays null-safe for historical bindings).
    ...(sealedTool?.executorEpoch !== undefined ? { executorEpoch: sealedTool.executorEpoch } : {}),
    tool: sealedTool
      ? {
          capability: sealedTool.capability,
          capabilityVersion: sealedTool.capabilityVersion,
          plugin: sealedTool.plugin,
          ...(sealedTool.application
            ? { application: structuredClone(sealedTool.application) }
            : {}),
          operations: [...sealedTool.operations],
          ...(sealedTool.executorEpoch !== undefined
            ? { executorEpoch: sealedTool.executorEpoch }
            : {}),
          ...(sealedTool.schemaDigest !== undefined
            ? { schemaDigest: sealedTool.schemaDigest }
            : {}),
          ...(sealedTool.publicationId !== undefined
            ? { publicationId: sealedTool.publicationId }
            : {})
        }
      : null
  };
}
