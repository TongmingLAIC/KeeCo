/**
 * Agent platform domain types. Mirrors the legacy authoring semantics:
 * - one current draft per agent; optimistic version CAS on every update;
 * - create idempotency binds a (key, sha256 fingerprint) pair — same key with
 *   a different fingerprint is a conflict, never a silent replay;
 * - the editor document is view-only state with its own CAS and a zoom floor;
 * - revisions are immutable append-only pins of a validated draft; no update
 *   or delete path exists.
 */

export type AgentPlatformErrorCode =
  | 'agent_creation_identity_invalid'
  | 'agent_creation_evidence_invalid'
  | 'agent_source_evidence_invalid'
  | 'agent_derivation_forbidden'
  | 'agent_service_license_invalid'
  | 'agent_service_license_forbidden'
  | 'agent_service_license_conflict'
  | 'agent_not_found'
  | 'agent_draft_not_found'
  | 'agent_editor_document_not_found'
  | 'agent_revision_not_found'
  | 'agent_candidate_not_found'
  | 'agent_decision_not_found'
  | 'agent_release_not_found'
  | 'agent_installation_not_found'
  | 'agent_installation_uninstalled'
  | 'agent_binding_drift'
  | 'agent_graph_unsupported'
  | 'native_build_artifact_conflict'
  | 'native_build_too_large'
  | 'native_graph_invalid'
  | 'native_artifact_invalid'
  | 'native_execution_unsupported'
  | 'native_build_forbidden'
  | 'agent_admission_forbidden'
  | 'agent_validation_unavailable'
  | 'agent_validation_policy_mismatch'
  | 'agent_validation_expired'
  | 'agent_approval_unverified'
  | 'workflow_not_found'
  | 'workflow_installation_not_found'
  | 'workflow_installation_conflict'
  | 'workflow_installation_removed'
  | 'workflow_installation_not_authorized'
  | 'workflow_draft_not_found'
  | 'workflow_editor_document_not_found'
  | 'workflow_revision_not_found'
  | 'workflow_snapshot_not_found'
  | 'agent_snapshot_not_found'
  | 'agent_debug_revision_not_found'
  | 'agent_debug_revision_expired'
  | 'agent_debug_trigger_not_admissible'
  | 'workflow_debug_revision_not_found'
  | 'workflow_debug_revision_expired'
  | 'workflow_debug_trigger_not_admissible'
  | 'workflow_candidate_not_found'
  | 'workflow_decision_not_found'
  | 'workflow_release_not_found'
  | 'workflow_runtime_revision_not_found'
  | 'agent_invalid'
  | 'agent_version_conflict'
  | 'agent_idempotency_conflict'
  | 'agent_name_conflict'
  | 'agent_spec_not_valid'
  | 'agent_approval_required'
  | 'agent_approval_revoked'
  | 'agent_release_revoked'
  | 'workflow_import_invalid'
  | 'workflow_patch_invalid'
  | 'workflow_patch_graph_required'
  | 'workflow_authorization_mode_invalid'
  | 'construction_not_found'
  | 'construction_invalid'
  | 'construction_source_invalid'
  | 'construction_draft_version_conflict'
  | 'construction_idempotency_conflict'
  | 'construction_execution_conflict'
  | 'construction_unavailable'
  | 'construction_output_unavailable'
  | 'construction_candidate_ineligible'
  | 'source_snapshot_binding_conflict'
  | 'agent_authoring_draft_invalid'
  | 'plugin_catalog_unavailable'
  | 'plugin_catalog_query_invalid'
  | 'plugin_invalid'
  | 'plugin_definition_not_found'
  | 'plugin_provider_revision_not_found'
  | 'plugin_resolution_candidate_required'
  | 'plugin_provider_selection_invalid'
  | 'plugin_provider_selection_duplicate'
  | 'plugin_provider_selection_incomplete'
  | 'plugin_dependency_unresolved'
  | 'plugin_definition_mismatch'
  | 'plugin_definition_conflict'
  | 'plugin_provider_conflict'
  | 'plugin_resolution_binding_conflict'
  | 'plugin_provider_revoked'
  | 'plugin_operation_not_allowed'
  | 'plugin_materialization_unavailable'
  | 'candidate_configuration_invalid'
  | 'candidate_configuration_target_invalid'
  | 'candidate_configuration_not_found'
  | 'candidate_configuration_resolvers_unavailable'
  | 'candidate_configuration_binding_conflict'
  | 'candidate_configuration_artifact_missing'
  | 'artifact_revision_not_found'
  | 'deployment_dependency_unresolved'
  | 'plugin_resolution_identity_mismatch'
  | 'plugin_resolution_duplicate'
  | 'plugin_resolution_unreferenced'
  | 'plugin_permission_contracted'
  | 'plugin_provider_schema_drift'
  | 'validation_evidence_invalid'
  | 'evidence_producer_identity_required'
  | 'evidence_producer_suite_forbidden'
  | 'validation_suite_not_required'
  | 'evidence_binding_conflict'
  | 'installation_configuration_unavailable'
  | 'installation_configuration_target_invalid'
  | 'installation_configuration_unknown'
  | 'installation_configuration_duplicate'
  | 'installation_configuration_value_invalid'
  | 'installation_configuration_secret_invalid'
  | 'installation_configuration_type_invalid'
  | 'installation_configuration_not_supported'
  | 'installation_configuration_corrupt'
  | 'installation_configuration_generation_conflict'
  | 'installation_manifest_invalid'
  | 'installation_manifest_digest_mismatch'
  | 'agent_lifecycle_required_field_missing';

export class AgentPlatformError extends Error {
  constructor(
    readonly code: AgentPlatformErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AgentPlatformError';
  }
}

export interface AgentRecord {
  readonly i18n?: import('@keeco/contracts').AssetI18n | undefined;
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly boundWorkflowId: string | null;
  /**
   * Server-side avatar identity: a bundled static path or
   * `attachment:<id>` on the agent attachment plane. Never a data URL —
   * uploaded bytes live in the attachment plane, not this row.
   */
  readonly avatarRef: string | null;
  /**
   * T7 runtime A2A deactivation (0226). Immutable per-revision spec facts
   * (protocolPolicy.a2a) republish to change; this live switch removes the
   * agent from A2A discovery and refuses new read-card/submit calls on the
   * NEXT request. In-flight runs keep their sealed bindings.
   */
  readonly a2aDisabled: boolean;
  readonly version: number;
  readonly idempotencyKey: string | null;
  readonly createFingerprint: string | null;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AgentDraftRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly spec: import('./spec.js').AgentSpec;
  readonly digest: string;
  readonly version: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Owned by the draft store; undefined denotes historical missing source tracking. */
  readonly sourceEvidence?: import('./source-evidence.js').AgentDraftSourceEvidence;
}

export interface EditorNodeView {
  readonly nodeId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EditorViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface EditorPanelState {
  readonly activePanel: string;
  readonly leftCollapsed: boolean;
  readonly rightCollapsed: boolean;
}

/** Editor-only grouping metadata; never compiled or executed. */
export interface AuthorizationGroup {
  readonly id: string;
  readonly kind: 'ucp_dap_authorization';
  readonly nodeIds: string[];
  readonly entryNodeId: string;
  readonly exitNodeId: string;
  readonly x: number;
  readonly y: number;
}

export interface EditorDocument {
  readonly nodeViews: EditorNodeView[];
  readonly viewport: EditorViewport;
  readonly collapsedGroupIds: string[];
  readonly nodeGroups: AuthorizationGroup[];
  readonly selectedElementIds: string[];
  readonly panel: EditorPanelState;
}

export interface DraftEditorDocumentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly draftId: string;
  readonly document: EditorDocument;
  readonly viewDigest: string;
  readonly viewVersion: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * Immutable authoring revision. candidateId/decisionId stay null until the
 * P12b admission chain mints revisions through candidates and decisions.
 */
export interface AgentRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly canonicalSpec: import('./spec.js').AgentSpec;
  readonly behaviorDigest: string;
  readonly revisionDigest: string;
  readonly candidateId: string | null;
  readonly decisionId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** P12c workflow records: same authoring idiom, presentation-free spec. */
export interface WorkflowRecord {
  readonly i18n?: import('@keeco/contracts').AssetI18n | undefined;
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly version: number;
  readonly idempotencyKey: string | null;
  readonly createFingerprint: string | null;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface WorkflowDraftRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly spec: import('./workflow-spec.js').WorkflowSpec;
  readonly digest: string;
  readonly version: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface WorkflowEditorDocumentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly draftId: string;
  readonly document: EditorDocument;
  readonly viewDigest: string;
  readonly viewVersion: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Append-only workflow revision; candidate/decision NULL until P12c admission parity. */
export interface WorkflowRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly canonicalSpec: import('./workflow-spec.js').WorkflowSpec;
  readonly behaviorDigest: string;
  readonly revisionDigest: string;
  readonly candidateId: string | null;
  readonly decisionId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}
