import type { RunSubmit } from '@keeco/contracts';
import type { DispatchClaim, RunScope } from '../store/port.js';
import type {
  BoundAgent,
  BoundModel,
  DispatchRevalidation,
  ExecutionBinding,
  ExecutionPrincipal,
  SubmissionRefusal,
  SubmissionResolution
} from './binding.js';

/** A model choice plus optional server-resolved plan facts; never a grant. */
export interface ModelSubmissionReference {
  readonly thinkingEffort?: 'low' | 'standard' | 'high';
  readonly speedPreference?: 'fast' | 'balanced' | 'stable';
  readonly identifier: string;
  readonly parameters?: import('@keeco/model-adapters/providers/parameters').ModelParameterSelections;
  readonly parameterProfileRevision?: string;
  readonly expected?: Pick<
    BoundModel,
    'modelCatalogId' | 'semanticDigest' | 'parameterProfileDigest'
  >;
}

export function matchesModelSelection(
  actual: BoundModel | null,
  selected: ModelSubmissionReference
): boolean {
  return (
    !!actual &&
    (actual.identifier === selected.identifier || actual.modelCatalogId === selected.identifier) &&
    (!selected.parameterProfileRevision ||
      actual.parameterProfileRevision === selected.parameterProfileRevision) &&
    (!selected.parameters ||
      Object.entries(selected.parameters).every(
        ([key, value]) => actual.parameters?.[key] === value
      )) &&
    (!selected.expected ||
      (actual.modelCatalogId === selected.expected.modelCatalogId &&
        actual.semanticDigest === selected.expected.semanticDigest &&
        actual.parameterProfileDigest === selected.expected.parameterProfileDigest))
  );
}

/** Explicit order so JSONB round trips cannot change a request digest. */
export function modelSelectionValue(selected: ModelSubmissionReference): ModelSubmissionReference {
  return {
    identifier: selected.identifier,
    ...(selected.thinkingEffort ? { thinkingEffort: selected.thinkingEffort } : {}),
    ...(selected.speedPreference ? { speedPreference: selected.speedPreference } : {}),
    ...(selected.parameterProfileRevision
      ? { parameterProfileRevision: selected.parameterProfileRevision }
      : {}),
    ...(selected.parameters
      ? {
          parameters: Object.fromEntries(
            Object.entries(selected.parameters).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          )
        }
      : {}),
    ...(selected.expected
      ? {
          expected: {
            modelCatalogId: selected.expected.modelCatalogId,
            semanticDigest: selected.expected.semanticDigest,
            ...(selected.expected.parameterProfileDigest
              ? { parameterProfileDigest: selected.expected.parameterProfileDigest }
              : {})
          }
        }
      : {})
  };
}

/** Server-proven selection, never accepted as an authorization grant. */
export interface AgentSubmissionReference {
  readonly agentId: string;
  readonly installationId: string;
  readonly sessionCapabilities?: true;
  readonly installationRevisionId?: string;
  readonly expected?: Pick<
    BoundAgent,
    'installationVersion' | 'releaseId' | 'revisionId' | 'revisionDigest'
  >;
}

/** Compare selection semantics without moving a previously accepted publication. */
export function matchesAgentSelection(
  actual: BoundAgent | null,
  selected: AgentSubmissionReference | null
): boolean {
  if (!selected) return actual === null;
  if (
    !actual ||
    actual.agentId !== selected.agentId ||
    actual.installationId !== selected.installationId
  )
    return false;
  const expected = selected.expected;
  return (
    !expected ||
    (actual.installationVersion === expected.installationVersion &&
      actual.releaseId === expected.releaseId &&
      actual.revisionId === expected.revisionId &&
      actual.revisionDigest === expected.revisionDigest)
  );
}

/**
 * E01 admission ports. agent-runtime owns the shapes; the production
 * implementation is composed in the app from the identity / agent-platform /
 * skills / plugin-platform / model-gateway read services and injected here —
 * the runtime never depends on those packages directly.
 *
 * Both ports fail closed: any 'ok: false' answer must prevent external calls,
 * and an implementation that cannot reach its dependencies answers
 * 'missing_service' instead of defaulting to allow.
 */
export interface SubmissionResolver {
  /** Final original-ledger commit; installed Agent and source pins require their owners. */
  withBindingCommitGuard?<T>(
    binding: ExecutionBinding,
    task: () => Promise<T>,
    options?: { newAdmission: boolean; capabilityId?: string }
  ): Promise<T>;
  resolveForSubmission(input: {
    /** Trusted execution lane may forbid discovery from expanding its tool ceiling. */
    readonly includeConnectionTools?: boolean;
    readonly onDemandPluginContext?: boolean;
    readonly preferLowEffort?: boolean;
    readonly plugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
    readonly automaticPlugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
    readonly catalogConsultation?: true;
    readonly connectors?: readonly import('@keeco/contracts').SessionConnectorSelection[];
    readonly submission: RunSubmit;
    readonly principal: ExecutionPrincipal | null;
    readonly scope: RunScope;
    /**
     * Agent context when the submission executes an installed agent branch
     * (collaboration multi-agent runs); null for free runs. The resolver
     * proves the installation pin → release → revision → candidate/decision
     * chain for exactly this agent.
     */
    readonly agent: AgentSubmissionReference | null;
    readonly agentDebug?: import('./binding.js').BoundAgentDebug;
    readonly model?: ModelSubmissionReference;
    /**
     * A previously sealed binding to REVALIDATE instead of re-resolving
     * (retry / waiting_input resume / recovery / branch rebuild). The
     * original revisions are inherited — a new publication or a moved
     * default must never silently change an accepted request; only
     * revocation/deprovisioning may refuse it.
     */
    readonly existing: ExecutionBinding | null;
  }): Promise<SubmissionResolution>;
}

export interface DispatchRevalidator {
  /**
   * Re-runs every authorization fact behind a persisted binding immediately
   * before a claimed call executes — covering model calls the same as tool
   * calls: binding integrity (closure digest), account status, release /
   * installation pins, model grants and route semantics, plugin operations,
   * skills. Route/model SEMANTIC drift (same id, changed protocol/upstream/
   * baseUrl) is refused as model_route_drift; a pure credential rotation is
   * not drift and stays allowed.
   */
  revalidateForDispatch(claim: DispatchClaim): Promise<DispatchRevalidation>;
}

/** The exact skill revisions a session catalog entry was admitted with. */
export interface CatalogSkillSelection {
  readonly kind: 'skill';
  readonly id: string;
  readonly skills: import('@keeco/contracts').CatalogSkillPin[];
}

/**
 * Verified skill-instruction assembly: the run service asks the
 * binding authority for the pinned skills' verified entry documents right
 * before it creates a model call. A refusal means the call is never created —
 * missing bytes, corrupt bytes and revoked revisions all cost zero model
 * requests. Implemented by the ExecutionBindingAuthority (the same object
 * that sealed the pins); the service never reads skill content itself.
 */
export interface ExecutionInstructionProvider {
  catalogInstructionsFor?(
    binding: ExecutionBinding,
    selection: CatalogSkillSelection,
    context: { signal?: AbortSignal; runId: string }
  ): ReturnType<ExecutionInstructionProvider['instructionsFor']>;

  /** A reference file of a skill the model found by name in the session catalog. */
  catalogReferenceFor?(
    binding: ExecutionBinding,
    selection: CatalogSkillSelection,
    revisionId: string,
    path: string,
    context: { signal?: AbortSignal; runId: string }
  ): ReturnType<NonNullable<ExecutionInstructionProvider['referenceFor']>>;

  referenceFor?(
    binding: ExecutionBinding,
    revisionId: string,
    path: string,
    context?: { signal?: AbortSignal; runId?: string }
  ): Promise<
    | {
        readonly ok: true;
        readonly path: string;
        readonly text: string;
        readonly contentDigest: string;
        readonly manifestDigest: string;
        readonly sourceTrust?: 'hub' | 'external';
      }
    | { readonly ok: false; readonly reason: SubmissionRefusal; readonly message: string }
  >;
  /**
   * E01 round-7: dispatch-time advancement passes its cancellation signal —
   * canceling the run ends an in-progress instruction read at the byte-IO
   * owner instead of leaving the assembly hanging. `runId` (when known)
   * rides along so use-fact evidence can name the run the bytes served.
   */
  instructionsFor(
    binding: ExecutionBinding,
    context?: { signal?: AbortSignal; runId?: string }
  ): Promise<
    | {
        readonly ok: true;
        readonly instructions: readonly {
          readonly sourceTrust?: 'hub' | 'external';
          readonly revisionId: string;
          readonly text: string;
        }[];
      }
    | { readonly ok: false; readonly reason: SubmissionRefusal; readonly message: string }
  >;
}

/** Submission-time context handed to AgentRunService.submit alongside the wire payload. */
export interface SubmissionContext {
  /** Trusted Session delegation, never accepted on the RunSubmit wire. */
  readonly sessionPlan?: import('@keeco/contracts').SessionPlanSubmission;
  /** Host-only admission constraint; never parsed from a user/model request. */
  readonly includeConnectionTools?: boolean;
  readonly onDemandPluginContext?: boolean;
  readonly preferLowEffort?: boolean;
  /** Verified target-owned attachment parts; trusted admission only, never RunSubmit wire. */
  readonly materialParts?: readonly import('@keeco/agent-protocol').ModelContentPart[];
  materialProvenance?: import('@keeco/agent-protocol').MaterialInputProvenance;
  readonly sessionAdmission?: import('../store/port.js').SessionRunAdmission;
  readonly sessionContext?: import('../context.js').RunSessionContext;
  readonly plugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
  /** Candidates from the host catalog. Unavailable optional products do not block the task. */
  readonly automaticPlugins?: readonly import('@keeco/contracts').SessionPluginSelection[];
  /** Only set after matching a live model delegate to the parent run's sealed catalog. */
  readonly catalogConsultation?: true;
  /**
   * T6 connector selections (Session input): references to the submitter's
   * authorized external-service accounts. Server-owned like the plugins list;
   * the resolver re-validates each authorization and seals only reference
   * facts — credentials never ride the wire, the context, or the binding.
   */
  readonly connectors?: readonly import('@keeco/contracts').SessionConnectorSelection[];
  /**
   * Explicit fixed skill revisions selected by the submitter (Session input
   * skill selection). Server-owned like the principal: the public RunSubmit
   * wire accepts no skill ids. Each entry is re-verified against the skills
   * authority (live, ready, digest-covered) before it is sealed into the
   * binding — an id alone grants nothing.
   */
  readonly skills?: readonly {
    skillId: string;
    revisionId: string;
    storeInstallationId?: string;
    storeInstallationRevisionId?: string;
  }[];
  readonly model?: ModelSubmissionReference;
  readonly context?: import('../context.js').RunContextReference;
  /** Server-owned policy (e.g. scheduled execution); overrides optional wire posture. */
  readonly approvalMode?: import('@keeco/contracts').ToolApprovalMode;
  readonly principal: ExecutionPrincipal | null;
  /** Installed-agent execution context; null for free runs. */
  readonly agent?: AgentSubmissionReference | null;
  readonly agentDebug?: import('./binding.js').BoundAgentDebug;
  /** Stored binding to inherit (retry/resume/rebuild); revalidated, never re-resolved. */
  readonly existingBinding?: ExecutionBinding | null;
  /**
   * E01 H1 — prior-run history the SERVER wants this submission to carry
   * (ordered reference pins from its own session/turn facts). Server-private
   * like the principal: the public RunSubmit wire accepts neither history nor
   * principal from a client body. The run service validates every reference
   * through the history reader before accepting; the sealed history joins the
   * idempotency digest.
   */
  readonly history?: { readonly references: readonly unknown[] } | null;
  /**
   * P14/F06 — the caller owns the pending → running transition. Used by the
   * workflow runtime's claim: submit() creates the ledger row only, no inline
   * initializeRun, because the graph port can only prove its execution row
   * AFTER the caller's CAS records the run mapping. The run stays pending and
   * sealed 'legacy', so the normal recover/dispatch path of the SAME service
   * advances it on the caller's next tick. Unrelated to the 'harness' bridge
   * seal, which excludes a run from the loop services forever.
   */
  readonly deferInitialization?: boolean;
}
