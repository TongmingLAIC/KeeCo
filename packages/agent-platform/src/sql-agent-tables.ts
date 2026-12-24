import { assetLocalization } from '@keeco/contracts';
import {
  defineTable,
  type EngineStatement,
  type EngineValue,
  type TableDefinition
} from '@keeco/storage/driver';
import { createHash } from 'node:crypto';
import {
  decodeCandidateConfigurationSnapshot,
  encodeCandidateConfigurationSnapshot,
  type CandidateConfigurationResolutionRecord
} from './candidate-configuration.js';
import { candidateWithValidatedSource } from './candidate-source.js';
import {
  marshalConstructionSource,
  unmarshalConstructionSource,
  type ArtifactRevision,
  type CandidateArtifactBinding,
  type CandidateSourceBinding,
  type ConstructionArtifactBinding,
  type ConstructionConversionPersistence,
  type ConstructionInput,
  type ConstructionRun,
  type ConstructionStepEvidence,
  type SourceSnapshot
} from './construction.js';
import type { AgentCreationEvidence } from './creation-evidence.js';
import type {
  AdmissionDecisionRecord,
  AgentCandidateRecord,
  AgentInstallationRecord,
  AgentReleaseRecord,
  AgentReleaseRevocationRecord
} from './lifecycle.js';
import type { AgentServiceLicense, AgentServiceLicenseRevocation } from './service-license.js';
import { draftWithValidatedSource } from './source-evidence.js';
import type { AgentSpec } from './spec.js';
import {
  AgentPlatformError,
  type AgentDraftRecord,
  type AgentRecord,
  type AgentRevisionRecord,
  type DraftEditorDocumentRecord
} from './types.js';
import {
  decodeValidationEvidenceSnapshot,
  encodeValidationEvidenceSnapshot,
  type ValidationEvidenceRecord
} from './validation-evidence.js';

export const agentsTable = defineTable({
  name: 'agents',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    name: { type: 'json' },
    bound_workflow_id: { type: 'text', nullable: true },
    version: { type: 'integer' },
    idempotency_key: { type: 'text', nullable: true },
    create_fingerprint: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    avatar_ref: { type: 'text', nullable: true },
    a2a_disabled: { type: 'boolean' },
    i18n: { type: 'json' }
  },
  unique: [['tenant_id', 'idempotency_key']]
});

export const agentDraftsTable = defineTable({
  name: 'agent_drafts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    spec: { type: 'json' },
    digest: { type: 'text' },
    version: { type: 'integer' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    source_evidence: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'agent_id']],
  indexes: [{ name: 'agent_drafts_tenant', columns: ['tenant_id', 'updated_at'] }]
});

export const agentEditorDocumentsTable = defineTable({
  name: 'agent_editor_documents',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    draft_id: { type: 'text' },
    document: { type: 'json' },
    view_digest: { type: 'text' },
    view_version: { type: 'integer' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'agent_id']]
});

export const agentRevisionsTable = defineTable({
  name: 'agent_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    canonical_spec: { type: 'json' },
    behavior_digest: { type: 'text' },
    revision_digest: { type: 'text' },
    candidate_id: { type: 'text', nullable: true },
    decision_id: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'agent_revisions_agent', columns: ['tenant_id', 'agent_id', 'created_at'] }]
});

export const agentCreationEvidenceTable = defineTable({
  name: 'agent_creation_evidence',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    user_id: { type: 'text' },
    payload: { type: 'json' }
  },
  unique: [['tenant_id', 'agent_id']],
  indexes: [{ name: 'agent_creation_evidence_owner', columns: ['tenant_id', 'user_id'] }]
});

export const agentServiceLicensesTable = defineTable({
  name: 'agent_service_licenses',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    agent_id: { type: 'text' },
    idempotency_key: { type: 'text' },
    payload: { type: 'json' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'idempotency_key']
  ],
  indexes: [{ name: 'agent_service_licenses_agent', columns: ['tenant_id', 'agent_id'] }]
});

export const agentServiceLicenseRevocationsTable = defineTable({
  name: 'agent_service_license_revocations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    license_id: { type: 'text' },
    payload: { type: 'json' }
  },
  unique: [['tenant_id', 'license_id']]
});

export const agentCandidatesTable = defineTable({
  name: 'agent_candidates',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    canonical_spec: { type: 'json' },
    behavior_digest: { type: 'text' },
    candidate_digest: { type: 'text' },
    compiler_version: { type: 'text' },
    required_suites: { type: 'json' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    source_evidence: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'agent_id', 'candidate_digest']],
  indexes: [{ name: 'agent_candidates_agent', columns: ['tenant_id', 'agent_id', 'created_at'] }]
});

export const agentAdmissionDecisionsTable = defineTable({
  name: 'agent_admission_decisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    candidate_id: { type: 'text' },
    candidate_digest: { type: 'text' },
    evidence_set_digest: { type: 'text' },
    waiver_set_digest: { type: 'text' },
    policy_revision: { type: 'text' },
    outcome: { type: 'text' },
    reason_codes: { type: 'json' },
    decision_digest: { type: 'text' },
    attestation_key_id: { type: 'text' },
    attestation: { type: 'text' },
    supersedes_decision_id: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'decision_digest']],
  indexes: [
    { name: 'agent_decisions_candidate', columns: ['tenant_id', 'candidate_id', 'created_at'] }
  ]
});

export const agentReleasesTable = defineTable({
  name: 'agent_releases',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    revision_id: { type: 'text' },
    revision_digest: { type: 'text' },
    channel: { type: 'text' },
    release_notes: { type: 'json' },
    rollout_constraints: { type: 'json' },
    release_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    audience: { type: 'text' },
    i18n: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'agent_id', 'revision_id', 'channel', 'audience']],
  indexes: [{ name: 'agent_releases_agent', columns: ['tenant_id', 'agent_id', 'created_at'] }]
});

export const agentReleaseRevocationsTable = defineTable({
  name: 'agent_release_revocations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    release_id: { type: 'text' },
    reason_code: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['release_id']]
});

export const agentInstallationsTable = defineTable({
  name: 'agent_installations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    release_id: { type: 'text' },
    status: { type: 'text' },
    version: { type: 'integer' },
    installed_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    uninstalled_at: { type: 'timestamp', nullable: true }
  },
  unique: [['tenant_id', 'agent_id']]
});

export const agentSourceSnapshotsTable = defineTable({
  name: 'agent_source_snapshots',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_version: { type: 'text' },
    provenance_digest: { type: 'text' },
    content_digest: { type: 'text' },
    diagnostic_codes: { type: 'json' },
    retrieved_at: { type: 'timestamp' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'agent_id', 'provenance_digest', 'content_digest']]
});

export const agentConstructionRunsTable = defineTable({
  name: 'agent_construction_runs',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    status: { type: 'text' },
    candidate_id: { type: 'text', nullable: true },
    attempt_count: { type: 'integer' },
    next_attempt_at: { type: 'timestamp' },
    fence_token: { type: 'integer' },
    last_error_code: { type: 'text', nullable: true },
    source_snapshot_id: { type: 'text', nullable: true },
    idempotency_key: { type: 'text', nullable: true },
    idempotency_fingerprint: { type: 'text', nullable: true },
    version: { type: 'integer' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'idempotency_key']],
  indexes: [
    { name: 'agent_construction_runs_agent', columns: ['tenant_id', 'agent_id', 'created_at'] }
  ]
});

export const agentConstructionInputsTable = defineTable({
  name: 'agent_construction_inputs',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    agent_id: { type: 'text' },
    base_draft_version: { type: 'integer' },
    source_kind: { type: 'text' },
    source_version: { type: 'text' },
    source_payload: { type: 'json' },
    source_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['run_id']]
});

export const agentConstructionOutputsTable = defineTable({
  name: 'agent_construction_outputs',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    agent_id: { type: 'text' },
    source_snapshot_id: { type: 'text' },
    adapter_kind: { type: 'text' },
    adapter_version: { type: 'text' },
    draft_spec: { type: 'json' },
    canonical_digest: { type: 'text', nullable: true },
    report: { type: 'json' },
    report_digest: { type: 'text' },
    outcome: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['run_id']]
});

export const agentConstructionResolutionItemsTable = defineTable({
  name: 'agent_construction_resolution_items',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    code: { type: 'text' },
    path: { type: 'text' },
    source_element_id: { type: 'text' },
    message: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'agent_construction_resolution_run', columns: ['tenant_id', 'run_id'] }]
});

export const agentConstructionStepEvidenceTable = defineTable({
  name: 'agent_construction_step_evidence',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    stage: { type: 'text' },
    outcome: { type: 'text' },
    attempt: { type: 'integer' },
    fence_token: { type: 'integer' },
    input_digest: { type: 'text' },
    output_digest: { type: 'text' },
    reason_codes: { type: 'json' },
    occurred_at: { type: 'timestamp' }
  },
  indexes: [
    { name: 'agent_construction_step_run', columns: ['tenant_id', 'run_id', 'occurred_at'] }
  ]
});

export const agentCandidateSourcesTable = defineTable({
  name: 'agent_candidate_sources',
  columns: {
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    agent_id: { type: 'text' },
    candidate_id: { type: 'text' },
    source_snapshot_id: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'run_id']],
  indexes: [{ name: 'agent_candidate_sources_candidate_idx', columns: ['candidate_id'] }]
});

export const agentArtifactRevisionsTable = defineTable({
  name: 'agent_artifact_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    agent_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_revision: { type: 'text' },
    source_digest: { type: 'text' },
    build_request_digest: { type: 'text' },
    build_plan_digest: { type: 'text' },
    artifact_reference: { type: 'text' },
    artifact_digest: { type: 'text' },
    runtime_manifest: { type: 'text' },
    manifest_digest: { type: 'text' },
    evidence: { type: 'json' },
    inspection_checks: { type: 'json' },
    policy_revision: { type: 'text' },
    environment_fingerprint: { type: 'text' },
    builder_identity: { type: 'text' },
    revision_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    native_bundle: { type: 'text', nullable: true }
  },
  unique: [
    ['tenant_id', 'revision_digest'],
    ['tenant_id', 'build_request_digest']
  ]
});

export const agentConstructionArtifactsTable = defineTable({
  name: 'agent_construction_artifacts',
  columns: {
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    agent_id: { type: 'text' },
    build_request_digest: { type: 'text' },
    artifact_revision_id: { type: 'text' },
    artifact_revision_digest: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'run_id']]
});

export const agentCandidateArtifactsTable = defineTable({
  name: 'agent_candidate_artifacts',
  columns: {
    tenant_id: { type: 'text' },
    candidate_id: { type: 'text' },
    agent_id: { type: 'text' },
    artifact_revision_id: { type: 'text' },
    artifact_revision_digest: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'candidate_id']]
});

export const agentCandidateConfigurationResolutionsTable = defineTable({
  name: 'agent_candidate_configuration_resolutions',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    agent_id: { type: 'text' },
    candidate_id: { type: 'text' },
    candidate_digest: { type: 'text' },
    artifact_revision_id: { type: 'text' },
    artifact_revision_digest: { type: 'text' },
    closure_digest: { type: 'text' },
    snapshot: { type: 'json' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'candidate_id']
  ],
  indexes: [
    {
      name: 'agent_candidate_configuration_resolutions_agent',
      columns: ['tenant_id', 'agent_id', 'created_at']
    }
  ]
});

export const agentEvidenceTable = defineTable({
  name: 'agent_evidence',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    agent_id: { type: 'text' },
    candidate_id: { type: 'text' },
    candidate_digest: { type: 'text' },
    suite: { type: 'text' },
    executor: { type: 'text' },
    environment_fingerprint: { type: 'text' },
    policy_revision: { type: 'text' },
    result: { type: 'text' },
    payload_digest: { type: 'text' },
    evidence_digest: { type: 'text' },
    reason_codes: { type: 'json' },
    findings: { type: 'json' },
    expires_at: { type: 'timestamp', nullable: true },
    snapshot: { type: 'json' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'candidate_id', 'evidence_digest']
  ],
  indexes: [
    {
      name: 'agent_evidence_list',
      columns: ['tenant_id', 'agent_id', 'candidate_id', 'created_at', 'id']
    },
    {
      name: 'agent_evidence_evaluation',
      columns: ['tenant_id', 'candidate_id', 'environment_fingerprint']
    }
  ]
});

/**
 * Advanced in the same transaction as every write to a table a guarded
 * publication consumer reads, so a consumer holding the revision it observed
 * refuses to commit on Agent state that changed after its reads.
 */
export const agentPublicationRevisionsTable = defineTable({
  name: 'agent_publication_revisions',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    revision: { type: 'integer' }
  }
});

export const agentTables = [
  agentsTable,
  agentDraftsTable,
  agentEditorDocumentsTable,
  agentRevisionsTable,
  agentCreationEvidenceTable,
  agentServiceLicensesTable,
  agentServiceLicenseRevocationsTable,
  agentCandidatesTable,
  agentAdmissionDecisionsTable,
  agentReleasesTable,
  agentReleaseRevocationsTable,
  agentInstallationsTable,
  agentSourceSnapshotsTable,
  agentConstructionRunsTable,
  agentConstructionInputsTable,
  agentConstructionOutputsTable,
  agentConstructionResolutionItemsTable,
  agentConstructionStepEvidenceTable,
  agentCandidateSourcesTable,
  agentArtifactRevisionsTable,
  agentConstructionArtifactsTable,
  agentCandidateArtifactsTable,
  agentCandidateConfigurationResolutionsTable,
  agentEvidenceTable,
  agentPublicationRevisionsTable
] as const;

export type Row = Record<string, EngineValue>;

export const iso = (value: Date | string): string =>
  (value instanceof Date ? value : new Date(value)).toISOString();
const instant = (value: EngineValue | undefined): Date => new Date(String(value));
const optionalInstant = (value: EngineValue | undefined): Date | null =>
  value === null || value === undefined ? null : instant(value);
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : JSON.parse(String(value));
const text = (value: EngineValue | undefined): string => String(value);
const optionalText = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

/**
 * The selected columns of `table`, qualified by `alias` when given. PostgreSQL
 * hands a JSON scalar back as the bare value, so every JSON column is read as
 * its text and parsed by the row mappers.
 */
export const selected = (table: TableDefinition, alias?: string): string =>
  Object.entries(table.columns)
    .map(([name, column]) => {
      const qualified = alias ? `${alias}.${name}` : name;
      return column.type === 'json' ? `CAST(${qualified} AS TEXT) AS ${name}` : qualified;
    })
    .join(', ');

const insert = (table: TableDefinition, values: Record<string, EngineValue>): EngineStatement => {
  const names = Object.keys(table.columns);
  for (const name of Object.keys(values))
    if (!names.includes(name)) throw new Error(`Unknown column ${table.name}.${name}`);
  const present = names.filter((name) => Object.hasOwn(values, name));
  return {
    sql: `INSERT INTO ${table.name} (${present.join(', ')}) VALUES (${present.map(() => '?').join(', ')})`,
    params: present.map((name) => values[name] ?? null)
  };
};

const defaultI18n = { defaultLocale: 'zh-CN', translations: {} };

export const constructionPayloadDigest = (payload: string): string =>
  `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;

/** The insert of one record, shared by the store and the SQLite checkpoint migration. */
export const agentRowInserts = {
  agent: (agent: AgentRecord): EngineStatement =>
    insert(agentsTable, {
      id: agent.id,
      tenant_id: agent.tenantId,
      name: JSON.stringify(agent.name),
      bound_workflow_id: agent.boundWorkflowId ?? null,
      version: agent.version,
      idempotency_key: agent.idempotencyKey ?? null,
      create_fingerprint: agent.createFingerprint ?? null,
      created_by: agent.createdBy,
      updated_by: agent.updatedBy,
      created_at: iso(agent.createdAt),
      updated_at: iso(agent.updatedAt),
      avatar_ref: agent.avatarRef ?? null,
      a2a_disabled: agent.a2aDisabled ? 1 : 0,
      i18n: JSON.stringify(agent.i18n ?? defaultI18n)
    }),
  draft: (draft: AgentDraftRecord): EngineStatement =>
    insert(agentDraftsTable, {
      id: draft.id,
      tenant_id: draft.tenantId,
      agent_id: draft.agentId,
      spec: JSON.stringify(draft.spec),
      digest: draft.digest,
      version: draft.version,
      created_by: draft.createdBy,
      updated_by: draft.updatedBy,
      created_at: iso(draft.createdAt),
      updated_at: iso(draft.updatedAt),
      source_evidence: draft.sourceEvidence ? JSON.stringify(draft.sourceEvidence) : null
    }),
  editor: (editor: DraftEditorDocumentRecord): EngineStatement =>
    insert(agentEditorDocumentsTable, {
      id: editor.id,
      tenant_id: editor.tenantId,
      agent_id: editor.agentId,
      draft_id: editor.draftId,
      document: JSON.stringify(editor.document),
      view_digest: editor.viewDigest,
      view_version: editor.viewVersion,
      created_by: editor.createdBy,
      updated_by: editor.updatedBy,
      created_at: iso(editor.createdAt),
      updated_at: iso(editor.updatedAt)
    }),
  revision: (revision: AgentRevisionRecord): EngineStatement =>
    insert(agentRevisionsTable, {
      id: revision.id,
      tenant_id: revision.tenantId,
      agent_id: revision.agentId,
      canonical_spec: JSON.stringify(revision.canonicalSpec),
      behavior_digest: revision.behaviorDigest,
      revision_digest: revision.revisionDigest,
      candidate_id: revision.candidateId ?? null,
      decision_id: revision.decisionId ?? null,
      created_by: revision.createdBy,
      created_at: iso(revision.createdAt)
    }),
  creationEvidence: (evidence: AgentCreationEvidence): EngineStatement =>
    insert(agentCreationEvidenceTable, {
      id: evidence.id,
      tenant_id: evidence.scope.tenantId,
      agent_id: evidence.agentId,
      user_id: evidence.scope.userId,
      payload: JSON.stringify(evidence)
    }),
  serviceLicense: (license: AgentServiceLicense): EngineStatement =>
    insert(agentServiceLicensesTable, {
      id: license.id,
      tenant_id: license.scope.tenantId,
      user_id: license.scope.userId,
      agent_id: license.agentId,
      idempotency_key: license.idempotencyKey,
      payload: JSON.stringify(license)
    }),
  serviceLicenseRevocation: (revocation: AgentServiceLicenseRevocation): EngineStatement =>
    insert(agentServiceLicenseRevocationsTable, {
      id: revocation.id,
      tenant_id: revocation.scope.tenantId,
      user_id: revocation.scope.userId,
      license_id: revocation.licenseId,
      payload: JSON.stringify(revocation)
    }),
  candidate: (candidate: AgentCandidateRecord): EngineStatement =>
    insert(agentCandidatesTable, {
      id: candidate.id,
      tenant_id: candidate.tenantId,
      agent_id: candidate.agentId,
      canonical_spec: JSON.stringify(candidate.canonicalSpec),
      behavior_digest: candidate.behaviorDigest,
      candidate_digest: candidate.candidateDigest,
      compiler_version: candidate.compilerVersion,
      required_suites: JSON.stringify(candidate.requiredSuites),
      created_by: candidate.createdBy,
      created_at: iso(candidate.createdAt),
      source_evidence: candidate.sourceEvidence ? JSON.stringify(candidate.sourceEvidence) : null
    }),
  decision: (decision: AdmissionDecisionRecord): EngineStatement =>
    insert(agentAdmissionDecisionsTable, {
      id: decision.id,
      tenant_id: decision.tenantId,
      agent_id: decision.agentId,
      candidate_id: decision.candidateId,
      candidate_digest: decision.candidateDigest,
      evidence_set_digest: decision.evidenceSetDigest,
      waiver_set_digest: decision.waiverSetDigest,
      policy_revision: decision.policyRevision,
      outcome: decision.outcome,
      reason_codes: JSON.stringify(decision.reasonCodes),
      decision_digest: decision.decisionDigest,
      attestation_key_id: decision.attestationKeyId,
      attestation: decision.attestation,
      supersedes_decision_id: decision.supersedesDecisionId ?? null,
      created_by: decision.createdBy,
      created_at: iso(decision.createdAt)
    }),
  release: (release: AgentReleaseRecord): EngineStatement =>
    insert(agentReleasesTable, {
      id: release.id,
      tenant_id: release.tenantId,
      agent_id: release.agentId,
      revision_id: release.revisionId,
      revision_digest: release.revisionDigest,
      channel: release.channel,
      release_notes: JSON.stringify(release.releaseNotes ?? ''),
      rollout_constraints: JSON.stringify(release.rolloutConstraints ?? []),
      release_digest: release.releaseDigest,
      created_by: release.createdBy,
      created_at: iso(release.createdAt),
      audience: release.audience ?? 'store',
      i18n: release.i18n ? JSON.stringify(release.i18n) : null
    }),
  revocation: (revocation: AgentReleaseRevocationRecord): EngineStatement =>
    insert(agentReleaseRevocationsTable, {
      id: revocation.id,
      tenant_id: revocation.tenantId,
      agent_id: revocation.agentId,
      release_id: revocation.releaseId,
      reason_code: revocation.reasonCode,
      created_by: revocation.createdBy,
      created_at: iso(revocation.createdAt)
    }),
  installation: (installation: AgentInstallationRecord): EngineStatement =>
    insert(agentInstallationsTable, {
      id: installation.id,
      tenant_id: installation.tenantId,
      agent_id: installation.agentId,
      release_id: installation.releaseId,
      status: installation.status,
      version: installation.version,
      installed_by: installation.installedBy,
      created_at: iso(installation.createdAt),
      updated_at: iso(installation.updatedAt),
      uninstalled_at: installation.uninstalledAt ? iso(installation.uninstalledAt) : null
    }),
  sourceSnapshot: (snapshot: SourceSnapshot): EngineStatement =>
    insert(agentSourceSnapshotsTable, {
      id: snapshot.id,
      tenant_id: snapshot.tenantId,
      agent_id: snapshot.agentId,
      source_kind: snapshot.sourceKind,
      source_version: snapshot.sourceVersion,
      provenance_digest: snapshot.provenanceDigest,
      content_digest: snapshot.contentDigest,
      diagnostic_codes: JSON.stringify(snapshot.diagnosticCodes),
      retrieved_at: iso(snapshot.retrievedAt),
      created_by: snapshot.createdBy,
      created_at: iso(snapshot.createdAt)
    }),
  constructionRun: (run: ConstructionRun): EngineStatement =>
    insert(agentConstructionRunsTable, {
      id: run.id,
      tenant_id: run.tenantId,
      agent_id: run.agentId,
      status: run.status,
      candidate_id: run.candidateId ?? null,
      attempt_count: run.attemptCount,
      next_attempt_at: iso(run.nextAttemptAt),
      fence_token: run.fenceToken,
      last_error_code: run.lastErrorCode ?? null,
      source_snapshot_id: run.sourceSnapshotId ?? null,
      idempotency_key: run.idempotencyKey ?? null,
      idempotency_fingerprint: run.idempotencyFingerprint ?? null,
      version: run.version,
      created_by: run.createdBy,
      updated_by: run.updatedBy,
      created_at: iso(run.createdAt),
      updated_at: iso(run.updatedAt)
    }),
  /** The stored payload is the exact text the source digest was computed over. */
  constructionInput: (input: ConstructionInput): EngineStatement => {
    const payload = marshalConstructionSource(input.source);
    if (constructionPayloadDigest(payload) !== input.sourceDigest)
      throw new AgentPlatformError(
        'construction_invalid',
        'construction input payload digest mismatch'
      );
    return insert(agentConstructionInputsTable, {
      id: input.id,
      tenant_id: input.tenantId,
      run_id: input.runId,
      agent_id: input.agentId,
      base_draft_version: input.baseDraftVersion,
      source_kind: input.source.kind,
      source_version: input.source.version,
      source_payload: payload,
      source_digest: input.sourceDigest,
      created_by: input.createdBy,
      created_at: iso(input.createdAt)
    });
  },
  constructionConversion: ({
    output,
    resolutionItems
  }: ConstructionConversionPersistence): EngineStatement[] => [
    insert(agentConstructionOutputsTable, {
      id: output.id,
      tenant_id: output.tenantId,
      run_id: output.runId,
      agent_id: output.agentId,
      source_snapshot_id: output.sourceSnapshotId,
      adapter_kind: output.adapterKind,
      adapter_version: output.adapterVersion,
      draft_spec: JSON.stringify(output.draftSpec),
      canonical_digest: output.canonicalDigest ?? null,
      report: JSON.stringify(output.report),
      report_digest: output.reportDigest,
      outcome: output.outcome,
      created_by: output.createdBy,
      created_at: iso(output.createdAt)
    }),
    ...resolutionItems.map((item) =>
      insert(agentConstructionResolutionItemsTable, {
        id: item.id,
        tenant_id: item.tenantId,
        run_id: item.runId,
        code: item.code,
        path: item.path,
        source_element_id: item.sourceElementId,
        message: item.message,
        created_at: iso(item.createdAt)
      })
    )
  ],
  constructionStep: (step: ConstructionStepEvidence): EngineStatement =>
    insert(agentConstructionStepEvidenceTable, {
      id: step.id,
      tenant_id: step.tenantId,
      run_id: step.runId,
      stage: step.stage,
      outcome: step.outcome,
      attempt: step.attempt,
      fence_token: step.fenceToken,
      input_digest: step.inputDigest,
      output_digest: step.outputDigest,
      reason_codes: JSON.stringify(step.reasonCodes),
      occurred_at: iso(step.occurredAt)
    }),
  candidateSource: (binding: CandidateSourceBinding): EngineStatement =>
    insert(agentCandidateSourcesTable, {
      tenant_id: binding.tenantId,
      run_id: binding.runId,
      agent_id: binding.agentId,
      candidate_id: binding.candidateId,
      source_snapshot_id: binding.sourceSnapshotId,
      created_at: iso(binding.createdAt)
    }),
  artifactRevision: (revision: ArtifactRevision): EngineStatement =>
    insert(agentArtifactRevisionsTable, {
      id: revision.id,
      tenant_id: revision.tenantId,
      agent_id: revision.agentId,
      source_kind: revision.sourceKind,
      source_revision: revision.sourceRevision,
      source_digest: revision.sourceDigest,
      build_request_digest: revision.buildRequestDigest,
      build_plan_digest: revision.buildPlanDigest,
      artifact_reference: revision.artifactReference,
      artifact_digest: revision.artifactDigest,
      runtime_manifest: revision.runtimeManifest,
      manifest_digest: revision.manifestDigest,
      evidence: JSON.stringify(revision.evidence),
      inspection_checks: JSON.stringify(revision.inspectionChecks),
      policy_revision: revision.policyRevision,
      environment_fingerprint: revision.environmentFingerprint,
      builder_identity: revision.builderIdentity,
      revision_digest: revision.revisionDigest,
      created_by: revision.createdBy,
      created_at: iso(revision.createdAt),
      native_bundle: revision.nativeBundle ?? null
    }),
  constructionArtifact: (binding: ConstructionArtifactBinding): EngineStatement =>
    insert(agentConstructionArtifactsTable, {
      tenant_id: binding.tenantId,
      run_id: binding.runId,
      agent_id: binding.agentId,
      build_request_digest: binding.buildRequestDigest,
      artifact_revision_id: binding.artifactRevisionId,
      artifact_revision_digest: binding.artifactRevisionDigest,
      created_at: iso(binding.createdAt)
    }),
  candidateArtifact: (binding: CandidateArtifactBinding): EngineStatement =>
    insert(agentCandidateArtifactsTable, {
      tenant_id: binding.tenantId,
      candidate_id: binding.candidateId,
      agent_id: binding.agentId,
      artifact_revision_id: binding.artifactRevisionId,
      artifact_revision_digest: binding.artifactRevisionDigest,
      created_at: iso(binding.createdAt)
    }),
  candidateConfiguration: (resolution: CandidateConfigurationResolutionRecord): EngineStatement =>
    insert(agentCandidateConfigurationResolutionsTable, {
      tenant_id: resolution.tenantId,
      id: resolution.id,
      agent_id: resolution.agentId,
      candidate_id: resolution.candidateId,
      candidate_digest: resolution.candidateDigest,
      artifact_revision_id: resolution.artifactRevisionId,
      artifact_revision_digest: resolution.artifactRevisionDigest,
      closure_digest: resolution.closureDigest,
      snapshot: JSON.stringify(encodeCandidateConfigurationSnapshot(resolution)),
      created_by: resolution.createdBy,
      created_at: iso(resolution.createdAt)
    }),
  evidence: (evidence: ValidationEvidenceRecord): EngineStatement =>
    insert(agentEvidenceTable, {
      tenant_id: evidence.tenantId,
      id: evidence.id,
      agent_id: evidence.agentId,
      candidate_id: evidence.candidateId,
      candidate_digest: evidence.candidateDigest,
      suite: evidence.suite,
      executor: evidence.executor,
      environment_fingerprint: evidence.environmentFingerprint,
      policy_revision: evidence.policyRevision,
      result: evidence.result,
      payload_digest: evidence.payloadDigest,
      evidence_digest: evidence.evidenceDigest,
      reason_codes: JSON.stringify(evidence.reasonCodes),
      findings: JSON.stringify(evidence.findings),
      expires_at: evidence.expiresAt ? iso(evidence.expiresAt) : null,
      snapshot: JSON.stringify(encodeValidationEvidenceSnapshot(evidence)),
      created_by: evidence.createdBy,
      created_at: iso(evidence.createdAt)
    })
};

export const agentRows = {
  agent: (row: Row): AgentRecord => {
    const name = json(row['name']) as string;
    const i18n = json(row['i18n']);
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      ...assetLocalization({ name, i18n }),
      name: assetLocalization({ name }).name,
      boundWorkflowId: optionalText(row['bound_workflow_id']),
      avatarRef: optionalText(row['avatar_ref']),
      a2aDisabled: Number(row['a2a_disabled']) === 1,
      version: Number(row['version']),
      idempotencyKey: optionalText(row['idempotency_key']),
      createFingerprint: optionalText(row['create_fingerprint']),
      createdBy: text(row['created_by']),
      updatedBy: text(row['updated_by']),
      createdAt: instant(row['created_at']),
      updatedAt: instant(row['updated_at'])
    };
  },
  draft: (row: Row): AgentDraftRecord => {
    const source = json(row['source_evidence']);
    return draftWithValidatedSource({
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      agentId: text(row['agent_id']),
      spec: json(row['spec']) as AgentSpec,
      digest: text(row['digest']),
      version: Number(row['version']),
      createdBy: text(row['created_by']),
      updatedBy: text(row['updated_by']),
      createdAt: instant(row['created_at']),
      updatedAt: instant(row['updated_at']),
      ...(source == null
        ? {}
        : { sourceEvidence: source as NonNullable<AgentDraftRecord['sourceEvidence']> })
    });
  },
  editor: (row: Row): DraftEditorDocumentRecord => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    draftId: text(row['draft_id']),
    document: json(row['document']) as DraftEditorDocumentRecord['document'],
    viewDigest: text(row['view_digest']),
    viewVersion: Number(row['view_version']),
    createdBy: text(row['created_by']),
    updatedBy: text(row['updated_by']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  }),
  revision: (row: Row): AgentRevisionRecord => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    canonicalSpec: json(row['canonical_spec']) as AgentSpec,
    behaviorDigest: text(row['behavior_digest']),
    revisionDigest: text(row['revision_digest']),
    candidateId: optionalText(row['candidate_id']),
    decisionId: optionalText(row['decision_id']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  candidate: (row: Row): AgentCandidateRecord => {
    const source = json(row['source_evidence']);
    return candidateWithValidatedSource({
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      agentId: text(row['agent_id']),
      canonicalSpec: json(row['canonical_spec']) as AgentSpec,
      behaviorDigest: text(row['behavior_digest']),
      candidateDigest: text(row['candidate_digest']),
      compilerVersion: text(row['compiler_version']),
      requiredSuites: json(row['required_suites']) as string[],
      createdBy: text(row['created_by']),
      createdAt: instant(row['created_at']),
      ...(source == null
        ? {}
        : { sourceEvidence: source as NonNullable<AgentCandidateRecord['sourceEvidence']> })
    });
  },
  decision: (row: Row): AdmissionDecisionRecord => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    candidateId: text(row['candidate_id']),
    candidateDigest: text(row['candidate_digest']),
    evidenceSetDigest: text(row['evidence_set_digest']),
    waiverSetDigest: text(row['waiver_set_digest']),
    policyRevision: text(row['policy_revision']),
    outcome: text(row['outcome']) as AdmissionDecisionRecord['outcome'],
    reasonCodes: json(row['reason_codes']) as string[],
    decisionDigest: text(row['decision_digest']),
    attestationKeyId: text(row['attestation_key_id']),
    attestation: text(row['attestation']),
    supersedesDecisionId: optionalText(row['supersedes_decision_id']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  release: (row: Row): AgentReleaseRecord => {
    const i18n = json(row['i18n']) as AgentReleaseRecord['i18n'] | null;
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      agentId: text(row['agent_id']),
      revisionId: text(row['revision_id']),
      revisionDigest: text(row['revision_digest']),
      channel: text(row['channel']) as AgentReleaseRecord['channel'],
      audience: text(row['audience']) as AgentReleaseRecord['audience'],
      releaseNotes: json(row['release_notes']) as AgentReleaseRecord['releaseNotes'],
      ...(i18n ? { i18n } : {}),
      rolloutConstraints: json(row['rollout_constraints']) as string[],
      releaseDigest: text(row['release_digest']),
      createdBy: text(row['created_by']),
      createdAt: instant(row['created_at'])
    };
  },
  revocation: (row: Row): AgentReleaseRevocationRecord => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    releaseId: text(row['release_id']),
    reasonCode: text(row['reason_code']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  installation: (row: Row): AgentInstallationRecord => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    releaseId: text(row['release_id']),
    status: text(row['status']) as AgentInstallationRecord['status'],
    version: Number(row['version']),
    installedBy: text(row['installed_by']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at']),
    uninstalledAt: optionalInstant(row['uninstalled_at'])
  }),
  sourceSnapshot: (row: Row): SourceSnapshot => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    sourceKind: text(row['source_kind']) as SourceSnapshot['sourceKind'],
    sourceVersion: text(row['source_version']),
    provenanceDigest: text(row['provenance_digest']),
    contentDigest: text(row['content_digest']),
    diagnosticCodes: json(row['diagnostic_codes']) as SourceSnapshot['diagnosticCodes'],
    retrievedAt: instant(row['retrieved_at']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  constructionRun: (row: Row): ConstructionRun => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    status: text(row['status']) as ConstructionRun['status'],
    candidateId: optionalText(row['candidate_id']),
    attemptCount: Number(row['attempt_count']),
    nextAttemptAt: instant(row['next_attempt_at']),
    fenceToken: Number(row['fence_token']),
    lastErrorCode: optionalText(row['last_error_code']),
    sourceSnapshotId: optionalText(row['source_snapshot_id']),
    idempotencyKey: optionalText(row['idempotency_key']),
    idempotencyFingerprint: optionalText(row['idempotency_fingerprint']),
    version: Number(row['version']),
    createdBy: text(row['created_by']),
    updatedBy: text(row['updated_by']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  }),
  constructionInput: (row: Row): ConstructionInput => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    runId: text(row['run_id']),
    agentId: text(row['agent_id']),
    baseDraftVersion: Number(row['base_draft_version']),
    source: unmarshalConstructionSource(JSON.stringify(json(row['source_payload']))),
    sourceDigest: text(row['source_digest']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  constructionOutput: (row: Row): ConstructionConversionPersistence['output'] => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    runId: text(row['run_id']),
    agentId: text(row['agent_id']),
    sourceSnapshotId: text(row['source_snapshot_id']),
    adapterKind: text(
      row['adapter_kind']
    ) as ConstructionConversionPersistence['output']['adapterKind'],
    adapterVersion: text(row['adapter_version']),
    draftSpec: json(row['draft_spec']) as AgentSpec,
    canonicalDigest: optionalText(row['canonical_digest']),
    report: json(row['report']) as ConstructionConversionPersistence['output']['report'],
    reportDigest: text(row['report_digest']),
    outcome: text(row['outcome']) as ConstructionConversionPersistence['output']['outcome'],
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  resolutionItem: (row: Row): ConstructionConversionPersistence['resolutionItems'][number] => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    runId: text(row['run_id']),
    code: text(row['code']),
    path: text(row['path']),
    sourceElementId: text(row['source_element_id']),
    message: text(row['message']),
    createdAt: instant(row['created_at'])
  }),
  constructionStep: (row: Row): ConstructionStepEvidence => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    runId: text(row['run_id']),
    stage: text(row['stage']) as ConstructionStepEvidence['stage'],
    outcome: text(row['outcome']) as ConstructionStepEvidence['outcome'],
    attempt: Number(row['attempt']),
    fenceToken: Number(row['fence_token']),
    inputDigest: text(row['input_digest']),
    outputDigest: text(row['output_digest']),
    reasonCodes: json(row['reason_codes']) as ConstructionStepEvidence['reasonCodes'],
    occurredAt: instant(row['occurred_at'])
  }),
  candidateSource: (row: Row): CandidateSourceBinding => ({
    tenantId: text(row['tenant_id']),
    runId: text(row['run_id']),
    agentId: text(row['agent_id']),
    candidateId: text(row['candidate_id']),
    sourceSnapshotId: text(row['source_snapshot_id']),
    createdAt: instant(row['created_at'])
  }),
  artifactRevision: (row: Row): ArtifactRevision => ({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    agentId: text(row['agent_id']),
    sourceKind: text(row['source_kind']) as ArtifactRevision['sourceKind'],
    ...(row['native_bundle'] !== null && row['native_bundle'] !== undefined
      ? { nativeBundle: text(row['native_bundle']) }
      : {}),
    sourceRevision: text(row['source_revision']),
    sourceDigest: text(row['source_digest']),
    buildRequestDigest: text(row['build_request_digest']),
    buildPlanDigest: text(row['build_plan_digest']),
    artifactReference: text(row['artifact_reference']),
    artifactDigest: text(row['artifact_digest']),
    runtimeManifest: text(row['runtime_manifest']),
    manifestDigest: text(row['manifest_digest']),
    evidence: json(row['evidence']) as ArtifactRevision['evidence'],
    inspectionChecks: json(row['inspection_checks']) as ArtifactRevision['inspectionChecks'],
    policyRevision: text(row['policy_revision']),
    environmentFingerprint: text(row['environment_fingerprint']),
    builderIdentity: text(row['builder_identity']),
    revisionDigest: text(row['revision_digest']),
    createdBy: text(row['created_by']),
    createdAt: instant(row['created_at'])
  }),
  candidateConfiguration: (row: Row): CandidateConfigurationResolutionRecord =>
    decodeCandidateConfigurationSnapshot(json(row['snapshot'])),
  evidence: (row: Row): ValidationEvidenceRecord =>
    decodeValidationEvidenceSnapshot(json(row['snapshot']), text(row['evidence_digest']))
};

/** SQLite statements creating the tables above; append a new version rather than editing these. */
export const sqliteAgentTableStatements: readonly EngineStatement[] = [
  {
    sql: `CREATE TABLE agents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, bound_workflow_id TEXT, version INTEGER NOT NULL, idempotency_key TEXT, create_fingerprint TEXT, created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, avatar_ref TEXT, a2a_disabled INTEGER NOT NULL, i18n TEXT NOT NULL, UNIQUE (tenant_id, idempotency_key))`
  },
  {
    sql: `CREATE TABLE agent_drafts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, spec TEXT NOT NULL, digest TEXT NOT NULL, version INTEGER NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, source_evidence TEXT, UNIQUE (tenant_id, agent_id))`
  },
  { sql: `CREATE INDEX agent_drafts_tenant ON agent_drafts (tenant_id, updated_at)` },
  {
    sql: `CREATE TABLE agent_editor_documents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, draft_id TEXT NOT NULL, document TEXT NOT NULL, view_digest TEXT NOT NULL, view_version INTEGER NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, agent_id))`
  },
  {
    sql: `CREATE TABLE agent_revisions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, canonical_spec TEXT NOT NULL, behavior_digest TEXT NOT NULL, revision_digest TEXT NOT NULL, candidate_id TEXT, decision_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL)`
  },
  {
    sql: `CREATE INDEX agent_revisions_agent ON agent_revisions (tenant_id, agent_id, created_at)`
  },
  {
    sql: `CREATE TABLE agent_creation_evidence (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, user_id TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE (tenant_id, agent_id))`
  },
  {
    sql: `CREATE INDEX agent_creation_evidence_owner ON agent_creation_evidence (tenant_id, user_id)`
  },
  {
    sql: `CREATE TABLE agent_service_licenses (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE (tenant_id, id), UNIQUE (tenant_id, idempotency_key))`
  },
  {
    sql: `CREATE INDEX agent_service_licenses_agent ON agent_service_licenses (tenant_id, agent_id)`
  },
  {
    sql: `CREATE TABLE agent_service_license_revocations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, license_id TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE (tenant_id, license_id))`
  },
  {
    sql: `CREATE TABLE agent_candidates (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, canonical_spec TEXT NOT NULL, behavior_digest TEXT NOT NULL, candidate_digest TEXT NOT NULL, compiler_version TEXT NOT NULL, required_suites TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, source_evidence TEXT, UNIQUE (tenant_id, agent_id, candidate_digest))`
  },
  {
    sql: `CREATE INDEX agent_candidates_agent ON agent_candidates (tenant_id, agent_id, created_at)`
  },
  {
    sql: `CREATE TABLE agent_admission_decisions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, candidate_id TEXT NOT NULL, candidate_digest TEXT NOT NULL, evidence_set_digest TEXT NOT NULL, waiver_set_digest TEXT NOT NULL, policy_revision TEXT NOT NULL, outcome TEXT NOT NULL, reason_codes TEXT NOT NULL, decision_digest TEXT NOT NULL, attestation_key_id TEXT NOT NULL, attestation TEXT NOT NULL, supersedes_decision_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, decision_digest))`
  },
  {
    sql: `CREATE INDEX agent_decisions_candidate ON agent_admission_decisions (tenant_id, candidate_id, created_at)`
  },
  {
    sql: `CREATE TABLE agent_releases (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, revision_id TEXT NOT NULL, revision_digest TEXT NOT NULL, channel TEXT NOT NULL, release_notes TEXT NOT NULL, rollout_constraints TEXT NOT NULL, release_digest TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, audience TEXT NOT NULL, i18n TEXT, UNIQUE (tenant_id, agent_id, revision_id, channel, audience))`
  },
  { sql: `CREATE INDEX agent_releases_agent ON agent_releases (tenant_id, agent_id, created_at)` },
  {
    sql: `CREATE TABLE agent_release_revocations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, release_id TEXT NOT NULL, reason_code TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (release_id))`
  },
  {
    sql: `CREATE TABLE agent_installations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, release_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, installed_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, uninstalled_at TEXT, UNIQUE (tenant_id, agent_id))`
  },
  {
    sql: `CREATE TABLE agent_source_snapshots (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_version TEXT NOT NULL, provenance_digest TEXT NOT NULL, content_digest TEXT NOT NULL, diagnostic_codes TEXT NOT NULL, retrieved_at TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, agent_id, provenance_digest, content_digest))`
  },
  {
    sql: `CREATE TABLE agent_construction_runs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, status TEXT NOT NULL, candidate_id TEXT, attempt_count INTEGER NOT NULL, next_attempt_at TEXT NOT NULL, fence_token INTEGER NOT NULL, last_error_code TEXT, source_snapshot_id TEXT, idempotency_key TEXT, idempotency_fingerprint TEXT, version INTEGER NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, idempotency_key))`
  },
  {
    sql: `CREATE INDEX agent_construction_runs_agent ON agent_construction_runs (tenant_id, agent_id, created_at)`
  },
  {
    sql: `CREATE TABLE agent_construction_inputs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, base_draft_version INTEGER NOT NULL, source_kind TEXT NOT NULL, source_version TEXT NOT NULL, source_payload TEXT NOT NULL, source_digest TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (run_id))`
  },
  {
    sql: `CREATE TABLE agent_construction_outputs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, source_snapshot_id TEXT NOT NULL, adapter_kind TEXT NOT NULL, adapter_version TEXT NOT NULL, draft_spec TEXT NOT NULL, canonical_digest TEXT, report TEXT NOT NULL, report_digest TEXT NOT NULL, outcome TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (run_id))`
  },
  {
    sql: `CREATE TABLE agent_construction_resolution_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, code TEXT NOT NULL, path TEXT NOT NULL, source_element_id TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL)`
  },
  {
    sql: `CREATE INDEX agent_construction_resolution_run ON agent_construction_resolution_items (tenant_id, run_id)`
  },
  {
    sql: `CREATE TABLE agent_construction_step_evidence (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, stage TEXT NOT NULL, outcome TEXT NOT NULL, attempt INTEGER NOT NULL, fence_token INTEGER NOT NULL, input_digest TEXT NOT NULL, output_digest TEXT NOT NULL, reason_codes TEXT NOT NULL, occurred_at TEXT NOT NULL)`
  },
  {
    sql: `CREATE INDEX agent_construction_step_run ON agent_construction_step_evidence (tenant_id, run_id, occurred_at)`
  },
  {
    sql: `CREATE TABLE agent_candidate_sources (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, candidate_id TEXT NOT NULL, source_snapshot_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, run_id))`
  },
  {
    sql: `CREATE INDEX agent_candidate_sources_candidate_idx ON agent_candidate_sources (candidate_id)`
  },
  {
    sql: `CREATE TABLE agent_artifact_revisions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_revision TEXT NOT NULL, source_digest TEXT NOT NULL, build_request_digest TEXT NOT NULL, build_plan_digest TEXT NOT NULL, artifact_reference TEXT NOT NULL, artifact_digest TEXT NOT NULL, runtime_manifest TEXT NOT NULL, manifest_digest TEXT NOT NULL, evidence TEXT NOT NULL, inspection_checks TEXT NOT NULL, policy_revision TEXT NOT NULL, environment_fingerprint TEXT NOT NULL, builder_identity TEXT NOT NULL, revision_digest TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, native_bundle TEXT, UNIQUE (tenant_id, revision_digest), UNIQUE (tenant_id, build_request_digest))`
  },
  {
    sql: `CREATE TABLE agent_construction_artifacts (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, build_request_digest TEXT NOT NULL, artifact_revision_id TEXT NOT NULL, artifact_revision_digest TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, run_id))`
  },
  {
    sql: `CREATE TABLE agent_candidate_artifacts (tenant_id TEXT NOT NULL, candidate_id TEXT NOT NULL, agent_id TEXT NOT NULL, artifact_revision_id TEXT NOT NULL, artifact_revision_digest TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, candidate_id))`
  },
  {
    sql: `CREATE TABLE agent_candidate_configuration_resolutions (tenant_id TEXT NOT NULL, id TEXT NOT NULL, agent_id TEXT NOT NULL, candidate_id TEXT NOT NULL, candidate_digest TEXT NOT NULL, artifact_revision_id TEXT NOT NULL, artifact_revision_digest TEXT NOT NULL, closure_digest TEXT NOT NULL, snapshot TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, id), UNIQUE (tenant_id, candidate_id))`
  },
  {
    sql: `CREATE INDEX agent_candidate_configuration_resolutions_agent ON agent_candidate_configuration_resolutions (tenant_id, agent_id, created_at)`
  },
  {
    sql: `CREATE TABLE agent_evidence (tenant_id TEXT NOT NULL, id TEXT NOT NULL, agent_id TEXT NOT NULL, candidate_id TEXT NOT NULL, candidate_digest TEXT NOT NULL, suite TEXT NOT NULL, executor TEXT NOT NULL, environment_fingerprint TEXT NOT NULL, policy_revision TEXT NOT NULL, result TEXT NOT NULL, payload_digest TEXT NOT NULL, evidence_digest TEXT NOT NULL, reason_codes TEXT NOT NULL, findings TEXT NOT NULL, expires_at TEXT, snapshot TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant_id, id), UNIQUE (tenant_id, candidate_id, evidence_digest))`
  },
  {
    sql: `CREATE INDEX agent_evidence_list ON agent_evidence (tenant_id, agent_id, candidate_id, created_at, id)`
  },
  {
    sql: `CREATE INDEX agent_evidence_evaluation ON agent_evidence (tenant_id, candidate_id, environment_fingerprint)`
  },
  {
    sql: `CREATE TABLE agent_publication_revisions (tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)`
  }
];
