import { assetLocalization } from '@keeco/contracts';
import {
  StorageEngineError,
  defineTable,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type TableDefinition
} from '@keeco/storage/driver';
import { draftTextBackup, migrateDraftText } from './draft-text.js';
import {
  decodeWorkflowPluginResolutionSnapshot,
  encodeWorkflowPluginResolutionSnapshot,
  type WorkflowPluginResolutionRecord
} from './plugin-resolution.js';
import type { PersonalDataOwner } from '@keeco/identity/portable';
import type { AgentPlatformStore, WorkflowListOptions } from './store.js';
import {
  assertWorkflowInstallationChange,
  workflowInstallationLimit,
  type WorkflowInstallationListOptions,
  type WorkflowInstallationRecord
} from './workflow-installation.js';
import {
  AgentPlatformError,
  type WorkflowDraftRecord,
  type WorkflowEditorDocumentRecord,
  type WorkflowRecord,
  type WorkflowRevisionRecord
} from './types.js';
import type {
  WorkflowAdmissionDecisionRecord,
  WorkflowAuthoringSnapshotRecord,
  WorkflowCandidateRecord,
  WorkflowProductionReleaseRecord,
  WorkflowReleaseRevocationRecord,
  WorkflowRuntimeRevisionRecord,
  WorkflowValidationEvidenceRecord
} from './workflow-lifecycle.js';
import type { WorkflowSpec } from './workflow-spec.js';

export const workflowsTable = defineTable({
  name: 'workflows',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    name: { type: 'json' },
    description: { type: 'json' },
    tags: { type: 'json' },
    version: { type: 'integer' },
    idempotency_key: { type: 'text', nullable: true },
    create_fingerprint: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    i18n: { type: 'json' }
  },
  unique: [['tenant_id', 'idempotency_key']]
});

export const workflowDraftsTable = defineTable({
  name: 'workflow_drafts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    spec: { type: 'json' },
    digest: { type: 'text' },
    version: { type: 'integer' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'workflow_id']],
  indexes: [{ name: 'workflow_drafts_tenant', columns: ['tenant_id', 'updated_at'] }]
});

export const workflowEditorDocumentsTable = defineTable({
  name: 'workflow_editor_documents',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    draft_id: { type: 'text' },
    document: { type: 'json' },
    view_digest: { type: 'text' },
    view_version: { type: 'integer' },
    created_by: { type: 'text' },
    updated_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'workflow_id']]
});

export const workflowRevisionsTable = defineTable({
  name: 'workflow_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    canonical_spec: { type: 'json' },
    behavior_digest: { type: 'text' },
    revision_digest: { type: 'text' },
    candidate_id: { type: 'text', nullable: true },
    decision_id: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'workflow_id', 'revision_digest']],
  indexes: [
    { name: 'workflow_revisions_workflow', columns: ['tenant_id', 'workflow_id', 'created_at'] }
  ]
});

export const workflowAuthoringSnapshotsTable = defineTable({
  name: 'workflow_authoring_snapshots',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    purpose: { type: 'text' },
    behavior_digest: { type: 'text' },
    view_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    canonical_spec: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'workflow_id', 'purpose', 'behavior_digest', 'view_digest']]
});

export const workflowCandidatesTable = defineTable({
  name: 'workflow_candidates',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    snapshot_id: { type: 'text' },
    canonical_spec: { type: 'json' },
    behavior_digest: { type: 'text' },
    candidate_digest: { type: 'text' },
    compiler_version: { type: 'text' },
    schema_version: { type: 'text' },
    required_suites: { type: 'json' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'workflow_id', 'candidate_digest'],
    ['tenant_id', 'workflow_id', 'id']
  ],
  indexes: [
    { name: 'workflow_candidates_workflow', columns: ['tenant_id', 'workflow_id', 'created_at'] }
  ]
});

export const workflowValidationEvidenceTable = defineTable({
  name: 'workflow_validation_evidence',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    candidate_id: { type: 'text' },
    candidate_digest: { type: 'text' },
    suite: { type: 'text' },
    result: { type: 'text' },
    reason_codes: { type: 'json' },
    findings: { type: 'json' },
    evidence_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'evidence_digest']],
  indexes: [
    { name: 'workflow_evidence_candidate', columns: ['tenant_id', 'candidate_id', 'created_at'] }
  ]
});

export const workflowAdmissionDecisionsTable = defineTable({
  name: 'workflow_admission_decisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    candidate_id: { type: 'text' },
    candidate_digest: { type: 'text' },
    outcome: { type: 'text' },
    reason_codes: { type: 'json' },
    decision_digest: { type: 'text' },
    supersedes_decision_id: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'decision_digest']],
  indexes: [
    { name: 'workflow_decisions_candidate', columns: ['tenant_id', 'candidate_id', 'created_at'] }
  ]
});

export const workflowProductionReleasesTable = defineTable({
  name: 'workflow_production_releases',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    revision_id: { type: 'text' },
    revision_digest: { type: 'text' },
    channel: { type: 'text' },
    release_notes: { type: 'json' },
    rollout_constraints: { type: 'json' },
    environment_id: { type: 'text' },
    execution_mode: { type: 'text', nullable: true },
    provider_id: { type: 'text', nullable: true },
    external_route_ref: { type: 'text', nullable: true },
    release_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    i18n: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'workflow_id', 'revision_id', 'channel']],
  indexes: [
    { name: 'workflow_releases_workflow', columns: ['tenant_id', 'workflow_id', 'created_at'] }
  ]
});

export const workflowReleaseRevocationsTable = defineTable({
  name: 'workflow_release_revocations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    release_id: { type: 'text' },
    reason_code: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['release_id']]
});

export const workflowRuntimeRevisionsTable = defineTable({
  name: 'workflow_runtime_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    release_id: { type: 'text' },
    revision_id: { type: 'text' },
    revision_digest: { type: 'text' },
    deployment_revision_id: { type: 'text' },
    deployment_revision_digest: { type: 'text' },
    plan_digest: { type: 'text' },
    revision_digest_value: { type: 'text' },
    composition_revision_id: { type: 'text' },
    composition_revision_digest: { type: 'text' },
    created_at: { type: 'timestamp' },
    plugin_resolution_digests: { type: 'json' }
  },
  unique: [['tenant_id', 'revision_digest_value'], ['release_id']],
  indexes: [
    {
      name: 'workflow_runtime_revisions_workflow',
      columns: ['tenant_id', 'workflow_id', 'created_at']
    }
  ]
});

export const workflowPluginResolutionsTable = defineTable({
  name: 'workflow_plugin_resolutions',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    workflow_id: { type: 'text' },
    candidate_id: { type: 'text' },
    binding_id: { type: 'text' },
    provider_revision_id: { type: 'text' },
    snapshot: { type: 'json' },
    resolution_digest: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'candidate_id', 'binding_id'],
    ['tenant_id', 'resolution_digest']
  ],
  indexes: [
    {
      name: 'workflow_plugin_resolutions_candidate',
      columns: ['tenant_id', 'candidate_id', 'binding_id']
    }
  ]
});

/** Exactly one of account_id and owner_id names a row's owner, by the kind of host that wrote it. */
export const workflowAccountInstallationsTable = defineTable({
  name: 'workflow_account_installations',
  columns: {
    id: { type: 'text', primaryKey: true },
    account_id: { type: 'text', nullable: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    release_id: { type: 'text' },
    runtime_revision_id: { type: 'text' },
    runtime_revision_digest: { type: 'text' },
    status: { type: 'text' },
    version: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    owner_id: { type: 'text', nullable: true }
  },
  unique: [
    ['account_id', 'workflow_id'],
    ['owner_id', 'workflow_id']
  ],
  indexes: [{ name: 'workflow_account_installations_page', columns: ['account_id', 'id'] }]
});

export const workflowTables = [
  workflowsTable,
  workflowDraftsTable,
  workflowEditorDocumentsTable,
  workflowRevisionsTable,
  workflowAuthoringSnapshotsTable,
  workflowCandidatesTable,
  workflowValidationEvidenceTable,
  workflowAdmissionDecisionsTable,
  workflowProductionReleasesTable,
  workflowReleaseRevocationsTable,
  workflowRuntimeRevisionsTable,
  workflowPluginResolutionsTable,
  workflowAccountInstallationsTable
] as const;

type Row = Record<string, EngineValue>;

const iso = (value: Date | string): string =>
  (value instanceof Date ? value : new Date(value)).toISOString();
const instant = (value: EngineValue | undefined): Date => new Date(String(value));
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : JSON.parse(String(value));

/**
 * PostgreSQL hands a JSON scalar back as the bare value, so every JSON column
 * is read as its text and parsed here.
 */
const columns = (table: TableDefinition): string =>
  Object.entries(table.columns)
    .map(([name, column]) => (column.type === 'json' ? `CAST(${name} AS TEXT) AS ${name}` : name))
    .join(', ');

const workflowColumns = columns(workflowsTable);
const draftColumns = columns(workflowDraftsTable);
const editorColumns = columns(workflowEditorDocumentsTable);
const revisionColumns = columns(workflowRevisionsTable);
const snapshotColumns = columns(workflowAuthoringSnapshotsTable);
const candidateColumns = columns(workflowCandidatesTable);
const evidenceColumns = columns(workflowValidationEvidenceTable);
const decisionColumns = columns(workflowAdmissionDecisionsTable);
const releaseColumns = columns(workflowProductionReleasesTable);
const revocationColumns = columns(workflowReleaseRevocationsTable);
const runtimeColumns = columns(workflowRuntimeRevisionsTable);
const resolutionColumns = columns(workflowPluginResolutionsTable);
const installationColumns = columns(workflowAccountInstallationsTable);

const defaultI18n = { defaultLocale: 'zh-CN', translations: {} };

/** The insert of one record, shared by the store and the SQLite checkpoint migration. */
export const workflowRowInserts = {
  workflow(workflow: WorkflowRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflows (id, tenant_id, name, description, tags, version,
           idempotency_key, create_fingerprint, created_by, updated_by, created_at, updated_at, i18n)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        workflow.id,
        workflow.tenantId,
        JSON.stringify(workflow.name),
        JSON.stringify(workflow.description),
        JSON.stringify(workflow.tags),
        workflow.version,
        workflow.idempotencyKey ?? null,
        workflow.createFingerprint ?? null,
        workflow.createdBy,
        workflow.updatedBy,
        iso(workflow.createdAt),
        iso(workflow.updatedAt),
        JSON.stringify(workflow.i18n ?? defaultI18n)
      ]
    };
  },
  draft(draft: WorkflowDraftRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_drafts (id, tenant_id, workflow_id, spec, digest, version,
           created_by, updated_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      params: [
        draft.id,
        draft.tenantId,
        draft.workflowId,
        JSON.stringify(draft.spec),
        draft.digest,
        draft.version,
        draft.createdBy,
        draft.updatedBy,
        iso(draft.createdAt),
        iso(draft.updatedAt)
      ]
    };
  },
  editor(editor: WorkflowEditorDocumentRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_editor_documents (id, tenant_id, workflow_id, draft_id, document,
           view_digest, view_version, created_by, updated_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        editor.id,
        editor.tenantId,
        editor.workflowId,
        editor.draftId,
        JSON.stringify(editor.document),
        editor.viewDigest,
        editor.viewVersion,
        editor.createdBy,
        editor.updatedBy,
        iso(editor.createdAt),
        iso(editor.updatedAt)
      ]
    };
  },
  revision(revision: WorkflowRevisionRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_revisions (id, tenant_id, workflow_id, canonical_spec,
           behavior_digest, revision_digest, candidate_id, decision_id, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      params: [
        revision.id,
        revision.tenantId,
        revision.workflowId,
        JSON.stringify(revision.canonicalSpec),
        revision.behaviorDigest,
        revision.revisionDigest,
        revision.candidateId ?? null,
        revision.decisionId ?? null,
        revision.createdBy,
        iso(revision.createdAt)
      ]
    };
  },
  snapshot(snapshot: WorkflowAuthoringSnapshotRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_authoring_snapshots
           (id, tenant_id, workflow_id, purpose, behavior_digest, view_digest, canonical_spec,
            created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      params: [
        snapshot.id,
        snapshot.tenantId,
        snapshot.workflowId,
        snapshot.purpose,
        snapshot.behaviorDigest,
        snapshot.viewDigest,
        snapshot.canonicalSpec !== undefined ? JSON.stringify(snapshot.canonicalSpec) : null,
        snapshot.createdBy,
        iso(snapshot.createdAt)
      ]
    };
  },
  candidate(candidate: WorkflowCandidateRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_candidates
           (id, tenant_id, workflow_id, snapshot_id, canonical_spec, behavior_digest,
            candidate_digest, compiler_version, schema_version, required_suites, created_by,
            created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        candidate.id,
        candidate.tenantId,
        candidate.workflowId,
        candidate.snapshotId,
        JSON.stringify(candidate.canonicalSpec),
        candidate.behaviorDigest,
        candidate.candidateDigest,
        candidate.compilerVersion,
        candidate.schemaVersion,
        JSON.stringify(candidate.requiredSuites),
        candidate.createdBy,
        iso(candidate.createdAt)
      ]
    };
  },
  evidence(evidence: WorkflowValidationEvidenceRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_validation_evidence
           (id, tenant_id, workflow_id, candidate_id, candidate_digest, suite, result,
            reason_codes, findings, evidence_digest, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        evidence.id,
        evidence.tenantId,
        evidence.workflowId,
        evidence.candidateId,
        evidence.candidateDigest,
        evidence.suite,
        evidence.result,
        JSON.stringify(evidence.reasonCodes),
        JSON.stringify(evidence.findings),
        evidence.evidenceDigest,
        evidence.createdBy,
        iso(evidence.createdAt)
      ]
    };
  },
  decision(decision: WorkflowAdmissionDecisionRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_admission_decisions
           (id, tenant_id, workflow_id, candidate_id, candidate_digest, outcome, reason_codes,
            decision_digest, supersedes_decision_id, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        decision.id,
        decision.tenantId,
        decision.workflowId,
        decision.candidateId,
        decision.candidateDigest,
        decision.outcome,
        JSON.stringify(decision.reasonCodes),
        decision.decisionDigest,
        decision.supersedesDecisionId ?? null,
        decision.createdBy,
        iso(decision.createdAt)
      ]
    };
  },
  release(release: WorkflowProductionReleaseRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_production_releases
           (id, tenant_id, workflow_id, revision_id, revision_digest, channel, release_notes,
            rollout_constraints, environment_id, execution_mode, provider_id, external_route_ref,
            release_digest, created_by, created_at, i18n)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        release.id,
        release.tenantId,
        release.workflowId,
        release.revisionId,
        release.revisionDigest,
        release.channel,
        JSON.stringify(release.releaseNotes),
        JSON.stringify(release.rolloutConstraints),
        release.environmentId,
        release.executionMode ?? null,
        release.providerId ?? null,
        release.externalRouteRef ?? null,
        release.releaseDigest,
        release.createdBy,
        iso(release.createdAt),
        JSON.stringify(release.i18n ?? null)
      ]
    };
  },
  revocation(revocation: WorkflowReleaseRevocationRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_release_revocations
           (id, tenant_id, workflow_id, release_id, reason_code, created_by, created_at)
         VALUES (?,?,?,?,?,?,?)`,
      params: [
        revocation.id,
        revocation.tenantId,
        revocation.workflowId,
        revocation.releaseId,
        revocation.reasonCode,
        revocation.createdBy,
        iso(revocation.createdAt)
      ]
    };
  },
  runtimeRevision(revision: WorkflowRuntimeRevisionRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_runtime_revisions
           (id, tenant_id, workflow_id, release_id, revision_id, revision_digest,
            deployment_revision_id, deployment_revision_digest, plan_digest,
            revision_digest_value, composition_revision_id, composition_revision_digest,
            plugin_resolution_digests, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        revision.id,
        revision.tenantId,
        revision.workflowId,
        revision.releaseId,
        revision.revisionId,
        revision.revisionDigest,
        revision.deploymentRevisionId,
        revision.deploymentRevisionDigest,
        revision.planDigest,
        revision.runtimeRevisionDigest,
        revision.compositionRevisionId,
        revision.compositionRevisionDigest,
        JSON.stringify(revision.pluginResolutionDigests),
        iso(revision.createdAt)
      ]
    };
  },
  installation(installation: WorkflowInstallationRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_account_installations
           (id, account_id, owner_id, tenant_id, workflow_id, release_id, runtime_revision_id,
            runtime_revision_digest, status, version, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        installation.id,
        installation.accountId ?? null,
        installation.ownerId ?? null,
        installation.tenantId,
        installation.workflowId,
        installation.releaseId,
        installation.runtimeRevisionId,
        installation.runtimeRevisionDigest,
        installation.status,
        installation.version,
        iso(installation.createdAt),
        iso(installation.updatedAt)
      ]
    };
  },
  pluginResolution(resolution: WorkflowPluginResolutionRecord): EngineStatement {
    return {
      sql: `INSERT INTO workflow_plugin_resolutions
           (tenant_id, id, workflow_id, candidate_id, binding_id, provider_revision_id,
            snapshot, resolution_digest, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      params: [
        resolution.tenantId,
        resolution.id,
        resolution.workflowId,
        resolution.candidateId,
        resolution.bindingId,
        resolution.providerRevisionId,
        JSON.stringify(encodeWorkflowPluginResolutionSnapshot(resolution)),
        resolution.resolutionDigest,
        resolution.createdBy,
        iso(resolution.createdAt)
      ]
    };
  }
};

/** Inserts unless the named unique key already holds a row; returns the row it inserted. */
const insertIgnoring = (
  statement: EngineStatement,
  target: string,
  returning: string
): EngineStatement => ({
  ...statement,
  sql: `${statement.sql} ON CONFLICT (${target}) DO NOTHING RETURNING ${returning}`
});

const expectationFailed = (error: unknown): boolean =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/** The same key the earlier PostgreSQL writers hashed for their advisory lock. */
const workflowCandidateResolutionsLock = (tenantId: string, candidateId: string): string =>
  JSON.stringify(['workflow-candidate-plugin-resolutions', tenantId, candidateId]);

export type SqlWorkflowMethods = Pick<
  AgentPlatformStore,
  | 'createWorkflow'
  | 'getWorkflow'
  | 'findWorkflowByIdempotencyKey'
  | 'listWorkflows'
  | 'saveWorkflow'
  | 'getWorkflowDraft'
  | 'saveWorkflowDraft'
  | 'getWorkflowEditorDocument'
  | 'saveWorkflowEditorDocument'
  | 'insertWorkflowRevision'
  | 'getWorkflowRevision'
  | 'listWorkflowRevisions'
  | 'insertWorkflowSnapshot'
  | 'findWorkflowSnapshot'
  | 'getWorkflowSnapshot'
  | 'insertWorkflowCandidate'
  | 'findWorkflowCandidateByDigest'
  | 'getWorkflowCandidate'
  | 'listWorkflowCandidates'
  | 'insertWorkflowEvidence'
  | 'listWorkflowEvidence'
  | 'insertWorkflowDecision'
  | 'getWorkflowDecision'
  | 'listWorkflowDecisionsForCandidate'
  | 'commitWorkflowPublication'
  | 'getWorkflowRelease'
  | 'listWorkflowReleases'
  | 'insertWorkflowReleaseRevocation'
  | 'getWorkflowReleaseRevocationForRelease'
  | 'getWorkflowRuntimeRevision'
  | 'getWorkflowRuntimeRevisionForRelease'
  | 'createOrGetWorkflowPluginResolutionsBatch'
  | 'listWorkflowPluginResolutions'
  | 'getWorkflowInstallation'
  | 'listWorkflowInstallations'
  | 'putWorkflowInstallation'
>;

export interface SqlWorkflowStoreOptions {
  /** The kind of personal-data owner this host keys installations by. */
  readonly personalDataOwner: keyof PersonalDataOwner;
}

/** The workflow authoring and production chain, on whichever engine the host supplies. */
export class SqlWorkflowStore implements SqlWorkflowMethods {
  private readonly ownerKey: keyof PersonalDataOwner;
  private readonly ownerColumn: 'account_id' | 'owner_id';

  constructor(
    protected readonly engine: StorageEngine,
    options: SqlWorkflowStoreOptions
  ) {
    this.ownerKey = options.personalDataOwner;
    this.ownerColumn = this.ownerKey === 'accountId' ? 'account_id' : 'owner_id';
  }

  async getWorkflowInstallation(
    owner: string,
    id: string
  ): Promise<WorkflowInstallationRecord | null> {
    const row = await this.one(
      `SELECT ${installationColumns} FROM workflow_account_installations
       WHERE ${this.ownerColumn} = ? AND id = ?`,
      [owner, id]
    );
    return row ? this.toInstallation(row) : null;
  }

  async listWorkflowInstallations(
    owner: string,
    options: WorkflowInstallationListOptions = {}
  ): Promise<WorkflowInstallationRecord[]> {
    const limit = workflowInstallationLimit(options);
    const beforeId = options.beforeId ?? null;
    const { rows } = await this.engine.query(
      `SELECT ${installationColumns} FROM workflow_account_installations
       WHERE ${this.ownerColumn} = ? AND (CAST(? AS TEXT) IS NULL OR id < ?)
         AND (? = 1 OR status = 'installed')
       ORDER BY id DESC LIMIT ?`,
      [owner, beforeId, beforeId, options.includeRemoved ? 1 : 0, limit]
    );
    return rows.map((row) => this.toInstallation(row));
  }

  /**
   * Version compare-and-swap on the row read, and the owner/workflow unique key
   * for a first install, decide every change without holding a lock.
   */
  async putWorkflowInstallation(
    row: WorkflowInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    const owner = row[this.ownerKey];
    if (!owner || row[this.ownerKey === 'accountId' ? 'ownerId' : 'accountId'] !== undefined)
      throw new AgentPlatformError(
        'agent_invalid',
        this.ownerKey === 'accountId' ? 'Cloud account required' : 'Local owner required'
      );
    const current = await this.one(
      `SELECT ${installationColumns} FROM workflow_account_installations
       WHERE ${this.ownerColumn} = ? AND workflow_id = ?`,
      [owner, row.workflowId]
    );
    assertWorkflowInstallationChange(
      current ? this.toInstallation(current) : null,
      row,
      expectedVersion
    );
    if (expectedVersion === null) {
      const { sql, params } = workflowRowInserts.installation(row);
      const inserted = await this.engine.query(
        `${sql} ON CONFLICT DO NOTHING RETURNING id`,
        params
      );
      if (inserted.rows.length !== 1)
        throw new AgentPlatformError(
          'workflow_installation_conflict',
          'Workflow installation already exists'
        );
      return;
    }
    const { changes } = await this.engine.query(
      `UPDATE workflow_account_installations
       SET release_id = ?, runtime_revision_id = ?, runtime_revision_digest = ?, status = ?,
           version = ?, updated_at = ?
       WHERE id = ? AND ${this.ownerColumn} = ? AND version = ?`,
      [
        row.releaseId,
        row.runtimeRevisionId,
        row.runtimeRevisionDigest,
        row.status,
        row.version,
        iso(row.updatedAt),
        row.id,
        owner,
        expectedVersion
      ]
    );
    if (changes !== 1)
      throw new AgentPlatformError(
        'workflow_installation_conflict',
        'Workflow installation changed'
      );
  }

  private toInstallation(row: Row): WorkflowInstallationRecord {
    return {
      id: String(row['id']),
      ...(this.ownerKey === 'accountId'
        ? { accountId: String(row['account_id']) }
        : { ownerId: String(row['owner_id']) }),
      tenantId: String(row['tenant_id']),
      workflowId: String(row['workflow_id']),
      releaseId: String(row['release_id']),
      runtimeRevisionId: String(row['runtime_revision_id']),
      runtimeRevisionDigest: String(row['runtime_revision_digest']),
      status: row['status'] as WorkflowInstallationRecord['status'],
      version: Number(row['version']),
      createdAt: instant(row['created_at']),
      updatedAt: instant(row['updated_at'])
    };
  }

  private async one(sql: string, params: readonly EngineValue[]): Promise<Row | null> {
    return (await this.engine.query(sql, params)).rows[0] ?? null;
  }

  async createWorkflow(
    workflow: WorkflowRecord,
    draft: WorkflowDraftRecord,
    editor: WorkflowEditorDocumentRecord
  ): Promise<void> {
    await this.engine.transaction([
      workflowRowInserts.workflow(workflow),
      workflowRowInserts.draft(draft),
      workflowRowInserts.editor(editor)
    ]);
  }

  async getWorkflow(tenantId: string, id: string): Promise<WorkflowRecord | null> {
    const row = await this.one(
      `SELECT ${workflowColumns} FROM workflows WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflow(row) : null;
  }

  async findWorkflowByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<WorkflowRecord | null> {
    const row = await this.one(
      `SELECT ${workflowColumns} FROM workflows WHERE tenant_id = ? AND idempotency_key = ?`,
      [tenantId, key]
    );
    return row ? toWorkflow(row) : null;
  }

  async listWorkflows(
    tenantId: string,
    options: WorkflowListOptions = {}
  ): Promise<WorkflowRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const createdBy = options.createdBy ?? null;
    const beforeId = options.beforeId ?? null;
    const { rows } = await this.engine.query(
      `SELECT ${workflowColumns} FROM workflows WHERE tenant_id = ?
       AND (CAST(? AS TEXT) IS NULL OR created_by = ?)
       AND (CAST(? AS TEXT) IS NULL OR id < ?)
       ORDER BY ${options.order === 'id' ? 'id DESC' : 'updated_at DESC, id DESC'} LIMIT ?`,
      [tenantId, createdBy, createdBy, beforeId, beforeId, limit]
    );
    return rows.map(toWorkflow);
  }

  async saveWorkflow(workflow: WorkflowRecord, expectedVersion: number): Promise<void> {
    const { changes } = await this.engine.query(
      `UPDATE workflows SET name = ?, description = ?, tags = ?, version = ?,
         updated_by = ?, updated_at = ?, i18n = ?
       WHERE tenant_id = ? AND id = ? AND version = ?`,
      [
        JSON.stringify(workflow.name),
        JSON.stringify(workflow.description),
        JSON.stringify(workflow.tags),
        workflow.version,
        workflow.updatedBy,
        iso(workflow.updatedAt),
        JSON.stringify(workflow.i18n ?? defaultI18n),
        workflow.tenantId,
        workflow.id,
        expectedVersion
      ]
    );
    if (changes === 1) return;
    const current = await this.getWorkflow(workflow.tenantId, workflow.id);
    if (!current) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected workflow version ${expectedVersion}, current is ${current.version}`
    );
  }

  /** Returns the draft in its current text form, upgrading the stored row first when needed. */
  async getWorkflowDraft(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowDraftRecord | null> {
    for (let attempt = 1; ; attempt++) {
      const row = await this.one(
        `SELECT ${draftColumns} FROM workflow_drafts WHERE tenant_id = ? AND workflow_id = ?`,
        [tenantId, workflowId]
      );
      if (!row) return null;
      const draft = toWorkflowDraft(row);
      const migrated = migrateDraftText('workflow', draft.spec);
      if (!migrated) return draft;
      try {
        // The version CAS keeps a concurrent save from being overwritten by the upgrade.
        await this.engine.transaction([
          draftTextBackup('workflow', draft.id, { ...row, spec: draft.spec }),
          {
            sql: `UPDATE workflow_drafts SET spec = ?, digest = ?, version = ?
                  WHERE id = ? AND version = ? RETURNING id`,
            params: [
              JSON.stringify(migrated.spec),
              migrated.digest,
              draft.version + 1,
              draft.id,
              draft.version
            ],
            expectRows: 1
          }
        ]);
        return {
          ...draft,
          spec: migrated.spec as WorkflowSpec,
          digest: migrated.digest,
          version: draft.version + 1
        };
      } catch (error) {
        if (!expectationFailed(error) || attempt === 3) throw error;
      }
    }
  }

  async saveWorkflowDraft(draft: WorkflowDraftRecord, expectedVersion: number): Promise<void> {
    const { changes } = await this.engine.query(
      `UPDATE workflow_drafts SET spec = ?, digest = ?, version = ?,
         updated_by = ?, updated_at = ?
       WHERE tenant_id = ? AND workflow_id = ? AND version = ?`,
      [
        JSON.stringify(draft.spec),
        draft.digest,
        draft.version,
        draft.updatedBy,
        iso(draft.updatedAt),
        draft.tenantId,
        draft.workflowId,
        expectedVersion
      ]
    );
    if (changes === 1) return;
    const current = await this.getWorkflowDraft(draft.tenantId, draft.workflowId);
    if (!current)
      throw new AgentPlatformError('workflow_draft_not_found', 'workflow draft not found');
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected draft version ${expectedVersion}, current is ${current.version}`
    );
  }

  async getWorkflowEditorDocument(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowEditorDocumentRecord | null> {
    const row = await this.one(
      `SELECT ${editorColumns} FROM workflow_editor_documents
       WHERE tenant_id = ? AND workflow_id = ?`,
      [tenantId, workflowId]
    );
    return row ? toWorkflowEditor(row) : null;
  }

  async saveWorkflowEditorDocument(
    document: WorkflowEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const { changes } = await this.engine.query(
      `UPDATE workflow_editor_documents SET document = ?, view_digest = ?, view_version = ?,
         updated_by = ?, updated_at = ?
       WHERE tenant_id = ? AND workflow_id = ? AND view_version = ?`,
      [
        JSON.stringify(document.document),
        document.viewDigest,
        document.viewVersion,
        document.updatedBy,
        iso(document.updatedAt),
        document.tenantId,
        document.workflowId,
        expectedViewVersion
      ]
    );
    if (changes === 1) return;
    const current = await this.getWorkflowEditorDocument(document.tenantId, document.workflowId);
    if (!current)
      throw new AgentPlatformError(
        'workflow_editor_document_not_found',
        'workflow editor document not found'
      );
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected view version ${expectedViewVersion}, current is ${current.viewVersion}`
    );
  }

  async insertWorkflowRevision(revision: WorkflowRevisionRecord): Promise<void> {
    const { sql, params } = workflowRowInserts.revision(revision);
    await this.engine.query(sql, params);
  }

  async getWorkflowRevision(tenantId: string, id: string): Promise<WorkflowRevisionRecord | null> {
    const row = await this.one(
      `SELECT ${revisionColumns} FROM workflow_revisions WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowRevision(row) : null;
  }

  async listWorkflowRevisions(
    tenantId: string,
    workflowId: string,
    options: { limit?: number } = {}
  ): Promise<WorkflowRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const { rows } = await this.engine.query(
      `SELECT ${revisionColumns} FROM workflow_revisions WHERE tenant_id = ? AND workflow_id = ?
       ORDER BY created_at DESC LIMIT ?`,
      [tenantId, workflowId, limit]
    );
    return rows.map(toWorkflowRevision);
  }

  async insertWorkflowSnapshot(snapshot: WorkflowAuthoringSnapshotRecord): Promise<void> {
    const { sql, params } = workflowRowInserts.snapshot(snapshot);
    await this.engine.query(sql, params);
  }

  async findWorkflowSnapshot(
    tenantId: string,
    workflowId: string,
    purpose: string,
    behaviorDigest: string,
    viewDigest: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    const row = await this.one(
      `SELECT ${snapshotColumns} FROM workflow_authoring_snapshots
       WHERE tenant_id = ? AND workflow_id = ? AND purpose = ?
         AND behavior_digest = ? AND view_digest = ?`,
      [tenantId, workflowId, purpose, behaviorDigest, viewDigest]
    );
    return row ? toWorkflowSnapshot(row) : null;
  }

  async getWorkflowSnapshot(
    tenantId: string,
    id: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    const row = await this.one(
      `SELECT ${snapshotColumns} FROM workflow_authoring_snapshots WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowSnapshot(row) : null;
  }

  async insertWorkflowCandidate(candidate: WorkflowCandidateRecord): Promise<void> {
    const { sql, params } = workflowRowInserts.candidate(candidate);
    await this.engine.query(sql, params);
  }

  async findWorkflowCandidateByDigest(
    tenantId: string,
    workflowId: string,
    candidateDigest: string
  ): Promise<WorkflowCandidateRecord | null> {
    const row = await this.one(
      `SELECT ${candidateColumns} FROM workflow_candidates
       WHERE tenant_id = ? AND workflow_id = ? AND candidate_digest = ?`,
      [tenantId, workflowId, candidateDigest]
    );
    return row ? toWorkflowCandidate(row) : null;
  }

  async getWorkflowCandidate(
    tenantId: string,
    id: string
  ): Promise<WorkflowCandidateRecord | null> {
    const row = await this.one(
      `SELECT ${candidateColumns} FROM workflow_candidates WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowCandidate(row) : null;
  }

  async listWorkflowCandidates(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowCandidateRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${candidateColumns} FROM workflow_candidates WHERE tenant_id = ? AND workflow_id = ?
       ORDER BY created_at DESC`,
      [tenantId, workflowId]
    );
    return rows.map(toWorkflowCandidate);
  }

  async insertWorkflowEvidence(
    evidence: WorkflowValidationEvidenceRecord
  ): Promise<WorkflowValidationEvidenceRecord | null> {
    const { sql, params } = insertIgnoring(
      workflowRowInserts.evidence(evidence),
      'tenant_id, evidence_digest',
      evidenceColumns
    );
    const row = (await this.engine.query(sql, params)).rows[0];
    return row ? toWorkflowEvidence(row) : null;
  }

  async listWorkflowEvidence(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowValidationEvidenceRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${evidenceColumns} FROM workflow_validation_evidence
       WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return rows.map(toWorkflowEvidence);
  }

  async insertWorkflowDecision(decision: WorkflowAdmissionDecisionRecord): Promise<void> {
    const { sql, params } = workflowRowInserts.decision(decision);
    await this.engine.query(sql, params);
  }

  async getWorkflowDecision(
    tenantId: string,
    id: string
  ): Promise<WorkflowAdmissionDecisionRecord | null> {
    const row = await this.one(
      `SELECT ${decisionColumns} FROM workflow_admission_decisions WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowDecision(row) : null;
  }

  async listWorkflowDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowAdmissionDecisionRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${decisionColumns} FROM workflow_admission_decisions
       WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return rows.map(toWorkflowDecision);
  }

  /** A replay of the same (workflow, revision, channel) returns the release first minted for it. */
  async commitWorkflowPublication(
    release: WorkflowProductionReleaseRecord,
    runtimeRevision: WorkflowRuntimeRevisionRecord
  ): Promise<{
    release: WorkflowProductionReleaseRecord;
    runtimeRevision: WorkflowRuntimeRevisionRecord;
    replayed: boolean;
  }> {
    if (
      runtimeRevision.tenantId !== release.tenantId ||
      runtimeRevision.workflowId !== release.workflowId ||
      runtimeRevision.releaseId !== release.id ||
      runtimeRevision.revisionId !== release.revisionId ||
      runtimeRevision.revisionDigest !== release.revisionDigest
    )
      throw new AgentPlatformError('agent_invalid', 'publication pins mismatch');
    return this.engine.transact(async (tx) => {
      const { sql, params } = insertIgnoring(
        workflowRowInserts.release(release),
        'tenant_id, workflow_id, revision_id, channel',
        releaseColumns
      );
      const inserted = (await tx.query(sql, params)).rows[0];
      if (inserted) {
        const pins = workflowRowInserts.runtimeRevision(runtimeRevision);
        await tx.query(pins.sql, pins.params);
        return { release: toWorkflowRelease(inserted), runtimeRevision, replayed: false };
      }
      const prior = (
        await tx.query(
          `SELECT ${releaseColumns} FROM workflow_production_releases
           WHERE tenant_id = ? AND workflow_id = ? AND revision_id = ? AND channel = ?`,
          [release.tenantId, release.workflowId, release.revisionId, release.channel]
        )
      ).rows[0];
      if (!prior) throw new AgentPlatformError('agent_invalid', 'release replay lookup failed');
      const priorPins = (
        await tx.query(
          `SELECT ${runtimeColumns} FROM workflow_runtime_revisions
           WHERE tenant_id = ? AND release_id = ?`,
          [release.tenantId, String(prior['id'])]
        )
      ).rows[0];
      if (!priorPins)
        throw new AgentPlatformError(
          'workflow_runtime_revision_not_found',
          'runtime revision missing for replayed release'
        );
      return {
        release: toWorkflowRelease(prior),
        runtimeRevision: toWorkflowRuntimeRevision(priorPins),
        replayed: true
      };
    });
  }

  async getWorkflowRelease(
    tenantId: string,
    id: string
  ): Promise<WorkflowProductionReleaseRecord | null> {
    const row = await this.one(
      `SELECT ${releaseColumns} FROM workflow_production_releases WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowRelease(row) : null;
  }

  async listWorkflowReleases(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowProductionReleaseRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${releaseColumns} FROM workflow_production_releases
       WHERE tenant_id = ? AND workflow_id = ? ORDER BY created_at DESC`,
      [tenantId, workflowId]
    );
    return rows.map(toWorkflowRelease);
  }

  async insertWorkflowReleaseRevocation(
    revocation: WorkflowReleaseRevocationRecord
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const { sql, params } = insertIgnoring(
      workflowRowInserts.revocation(revocation),
      'release_id',
      revocationColumns
    );
    const row = (await this.engine.query(sql, params)).rows[0];
    return row ? toWorkflowRevocation(row) : null;
  }

  async getWorkflowReleaseRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const row = await this.one(
      `SELECT ${revocationColumns} FROM workflow_release_revocations
       WHERE tenant_id = ? AND release_id = ?`,
      [tenantId, releaseId]
    );
    return row ? toWorkflowRevocation(row) : null;
  }

  async getWorkflowRuntimeRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    const row = await this.one(
      `SELECT ${runtimeColumns} FROM workflow_runtime_revisions WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? toWorkflowRuntimeRevision(row) : null;
  }

  async getWorkflowRuntimeRevisionForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    const row = await this.one(
      `SELECT ${runtimeColumns} FROM workflow_runtime_revisions
       WHERE tenant_id = ? AND release_id = ?`,
      [tenantId, releaseId]
    );
    return row ? toWorkflowRuntimeRevision(row) : null;
  }

  async createOrGetWorkflowPluginResolutionsBatch(
    resolutions: readonly WorkflowPluginResolutionRecord[]
  ): Promise<WorkflowPluginResolutionRecord[]> {
    if (resolutions.length === 0) return [];
    const { tenantId, candidateId, workflowId, candidateDigest } = resolutions[0]!;
    const requested = new Map<string, WorkflowPluginResolutionRecord>();
    const ids = new Set<string>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== tenantId ||
        resolution.candidateId !== candidateId ||
        resolution.workflowId !== workflowId ||
        resolution.candidateDigest !== candidateDigest ||
        requested.has(resolution.bindingId) ||
        ids.has(resolution.id)
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Workflow candidate plugin resolution set is inconsistent.'
        );
      requested.set(resolution.bindingId, resolution);
      ids.add(resolution.id);
    }
    const stored = await this.engine.transact(async (tx) => {
      // Every writer of a candidate's resolutions holds this key, so the set read below is complete.
      await tx.lock(workflowCandidateResolutionsLock(tenantId, candidateId));
      try {
        await tx.guard([
          {
            sql: `SELECT id FROM workflow_candidates
                  WHERE tenant_id = ? AND workflow_id = ? AND id = ? AND candidate_digest = ?`,
            params: [tenantId, workflowId, candidateId, candidateDigest],
            expectRows: 1
          }
        ]);
      } catch (error) {
        if (!expectationFailed(error)) throw error;
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Workflow plugin resolution candidate identity is invalid.'
        );
      }
      const existing = (
        await tx.query(
          `SELECT ${resolutionColumns} FROM workflow_plugin_resolutions
           WHERE tenant_id = ? AND candidate_id = ?`,
          [tenantId, candidateId]
        )
      ).rows.map(toWorkflowPluginResolution);
      if (existing.length > 0) {
        if (
          existing.length !== requested.size ||
          existing.some(
            (resolution) =>
              requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
          )
        )
          throw new AgentPlatformError(
            'plugin_resolution_binding_conflict',
            'Workflow candidate plugin resolution set conflicts with stored content.'
          );
        return existing;
      }
      const inserted: WorkflowPluginResolutionRecord[] = [];
      for (const resolution of resolutions) {
        const { sql, params } = workflowRowInserts.pluginResolution(resolution);
        const row = (await tx.query(`${sql} RETURNING ${resolutionColumns}`, params)).rows[0]!;
        inserted.push(toWorkflowPluginResolution(row));
      }
      return inserted;
    });
    return stored.sort((a, b) => a.bindingId.localeCompare(b.bindingId));
  }

  async listWorkflowPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowPluginResolutionRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${resolutionColumns} FROM workflow_plugin_resolutions
       WHERE tenant_id = ? AND candidate_id = ?
       ORDER BY binding_id, provider_revision_id, id`,
      [tenantId, candidateId]
    );
    return rows.map(toWorkflowPluginResolution);
  }
}

const toWorkflow = (row: Row): WorkflowRecord => {
  const name = json(row['name']) as string;
  const description = json(row['description']) as string;
  return {
    ...assetLocalization({ name, description, i18n: json(row['i18n']) }),
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    name: assetLocalization({ name }).name,
    description: assetLocalization({ description }).description,
    tags: json(row['tags']) as string[],
    version: Number(row['version']),
    idempotencyKey: row['idempotency_key'] === null ? null : String(row['idempotency_key']),
    createFingerprint:
      row['create_fingerprint'] === null ? null : String(row['create_fingerprint']),
    createdBy: String(row['created_by']),
    updatedBy: String(row['updated_by']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  };
};

const toWorkflowDraft = (row: Row): WorkflowDraftRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  spec: json(row['spec']) as WorkflowSpec,
  digest: String(row['digest']),
  version: Number(row['version']),
  createdBy: String(row['created_by']),
  updatedBy: String(row['updated_by']),
  createdAt: instant(row['created_at']),
  updatedAt: instant(row['updated_at'])
});

const toWorkflowEditor = (row: Row): WorkflowEditorDocumentRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  draftId: String(row['draft_id']),
  document: json(row['document']) as WorkflowEditorDocumentRecord['document'],
  viewDigest: String(row['view_digest']),
  viewVersion: Number(row['view_version']),
  createdBy: String(row['created_by']),
  updatedBy: String(row['updated_by']),
  createdAt: instant(row['created_at']),
  updatedAt: instant(row['updated_at'])
});

const toWorkflowRevision = (row: Row): WorkflowRevisionRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  canonicalSpec: json(row['canonical_spec']) as WorkflowSpec,
  behaviorDigest: String(row['behavior_digest']),
  revisionDigest: String(row['revision_digest']),
  candidateId: row['candidate_id'] === null ? null : String(row['candidate_id']),
  decisionId: row['decision_id'] === null ? null : String(row['decision_id']),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowSnapshot = (row: Row): WorkflowAuthoringSnapshotRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  purpose: row['purpose'] as WorkflowAuthoringSnapshotRecord['purpose'],
  behaviorDigest: String(row['behavior_digest']),
  viewDigest: String(row['view_digest']),
  ...(row['canonical_spec'] !== null ? { canonicalSpec: json(row['canonical_spec']) } : {}),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowCandidate = (row: Row): WorkflowCandidateRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  snapshotId: String(row['snapshot_id']),
  canonicalSpec: json(row['canonical_spec']),
  behaviorDigest: String(row['behavior_digest']),
  candidateDigest: String(row['candidate_digest']),
  compilerVersion: String(row['compiler_version']),
  schemaVersion: String(row['schema_version']),
  requiredSuites: json(row['required_suites']) as string[],
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowEvidence = (row: Row): WorkflowValidationEvidenceRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  candidateId: String(row['candidate_id']),
  candidateDigest: String(row['candidate_digest']),
  suite: String(row['suite']),
  result: row['result'] as WorkflowValidationEvidenceRecord['result'],
  reasonCodes: json(row['reason_codes']) as string[],
  findings: json(row['findings']) as WorkflowValidationEvidenceRecord['findings'],
  evidenceDigest: String(row['evidence_digest']),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowDecision = (row: Row): WorkflowAdmissionDecisionRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  candidateId: String(row['candidate_id']),
  candidateDigest: String(row['candidate_digest']),
  outcome: row['outcome'] as WorkflowAdmissionDecisionRecord['outcome'],
  reasonCodes: json(row['reason_codes']) as string[],
  decisionDigest: String(row['decision_digest']),
  supersedesDecisionId:
    row['supersedes_decision_id'] === null ? null : String(row['supersedes_decision_id']),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowRelease = (row: Row): WorkflowProductionReleaseRecord => {
  const i18n = json(row['i18n']) as WorkflowProductionReleaseRecord['i18n'] | null;
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    workflowId: String(row['workflow_id']),
    revisionId: String(row['revision_id']),
    revisionDigest: String(row['revision_digest']),
    channel: row['channel'] as WorkflowProductionReleaseRecord['channel'],
    releaseNotes: json(row['release_notes']) as string,
    ...(i18n ? { i18n } : {}),
    rolloutConstraints: json(row['rollout_constraints']) as string[],
    environmentId: String(row['environment_id']),
    executionMode: row['execution_mode'] as WorkflowProductionReleaseRecord['executionMode'],
    providerId: row['provider_id'] === null ? null : String(row['provider_id']),
    externalRouteRef: row['external_route_ref'] === null ? null : String(row['external_route_ref']),
    releaseDigest: String(row['release_digest']),
    createdBy: String(row['created_by']),
    createdAt: instant(row['created_at'])
  };
};

const toWorkflowRevocation = (row: Row): WorkflowReleaseRevocationRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  releaseId: String(row['release_id']),
  reasonCode: String(row['reason_code']),
  createdBy: String(row['created_by']),
  createdAt: instant(row['created_at'])
});

const toWorkflowRuntimeRevision = (row: Row): WorkflowRuntimeRevisionRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  workflowId: String(row['workflow_id']),
  releaseId: String(row['release_id']),
  revisionId: String(row['revision_id']),
  revisionDigest: String(row['revision_digest']),
  deploymentRevisionId: String(row['deployment_revision_id']),
  deploymentRevisionDigest: String(row['deployment_revision_digest']),
  planDigest: String(row['plan_digest']),
  runtimeRevisionDigest: String(row['revision_digest_value']),
  compositionRevisionId: String(row['composition_revision_id']),
  compositionRevisionDigest: String(row['composition_revision_digest']),
  pluginResolutionDigests: json(row['plugin_resolution_digests']) as string[],
  createdAt: instant(row['created_at'])
});

/** A row that disagrees with its sealed snapshot is refused rather than returned. */
const toWorkflowPluginResolution = (row: Row): WorkflowPluginResolutionRecord => {
  const resolution = decodeWorkflowPluginResolutionSnapshot(json(row['snapshot']), {
    id: String(row['id']),
    resolutionDigest: String(row['resolution_digest']),
    createdBy: String(row['created_by']),
    createdAt: instant(row['created_at'])
  });
  if (
    resolution.tenantId !== row['tenant_id'] ||
    resolution.workflowId !== row['workflow_id'] ||
    resolution.candidateId !== row['candidate_id'] ||
    resolution.bindingId !== row['binding_id'] ||
    resolution.providerRevisionId !== row['provider_revision_id']
  )
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Workflow plugin resolution row does not match its sealed snapshot.'
    );
  return resolution;
};

/** SQLite statements creating the tables above; PostgreSQL's come from `migrations/`. */
export const sqliteWorkflowTableStatements: readonly EngineStatement[] = [
  {
    sql: `CREATE TABLE workflows(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL,tags TEXT NOT NULL,version INTEGER NOT NULL,idempotency_key TEXT,create_fingerprint TEXT,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,i18n TEXT NOT NULL,UNIQUE(tenant_id,idempotency_key))`
  },
  {
    sql: `CREATE TABLE workflow_drafts(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,spec TEXT NOT NULL,digest TEXT NOT NULL,version INTEGER NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(tenant_id,workflow_id))`
  },
  { sql: 'CREATE INDEX workflow_drafts_tenant ON workflow_drafts(tenant_id,updated_at)' },
  {
    sql: `CREATE TABLE workflow_editor_documents(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,draft_id TEXT NOT NULL,document TEXT NOT NULL,view_digest TEXT NOT NULL,view_version INTEGER NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(tenant_id,workflow_id))`
  },
  {
    sql: `CREATE TABLE workflow_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,canonical_spec TEXT NOT NULL,behavior_digest TEXT NOT NULL,revision_digest TEXT NOT NULL,candidate_id TEXT,decision_id TEXT,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,workflow_id,revision_digest))`
  },
  {
    sql: 'CREATE INDEX workflow_revisions_workflow ON workflow_revisions(tenant_id,workflow_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_authoring_snapshots(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,purpose TEXT NOT NULL,behavior_digest TEXT NOT NULL,view_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,canonical_spec TEXT,UNIQUE(tenant_id,workflow_id,purpose,behavior_digest,view_digest))`
  },
  {
    sql: `CREATE TABLE workflow_candidates(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,canonical_spec TEXT NOT NULL,behavior_digest TEXT NOT NULL,candidate_digest TEXT NOT NULL,compiler_version TEXT NOT NULL,schema_version TEXT NOT NULL,required_suites TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,workflow_id,candidate_digest),UNIQUE(tenant_id,workflow_id,id))`
  },
  {
    sql: 'CREATE INDEX workflow_candidates_workflow ON workflow_candidates(tenant_id,workflow_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_validation_evidence(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,candidate_id TEXT NOT NULL,candidate_digest TEXT NOT NULL,suite TEXT NOT NULL,result TEXT NOT NULL,reason_codes TEXT NOT NULL,findings TEXT NOT NULL,evidence_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,evidence_digest))`
  },
  {
    sql: 'CREATE INDEX workflow_evidence_candidate ON workflow_validation_evidence(tenant_id,candidate_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_admission_decisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,candidate_id TEXT NOT NULL,candidate_digest TEXT NOT NULL,outcome TEXT NOT NULL,reason_codes TEXT NOT NULL,decision_digest TEXT NOT NULL,supersedes_decision_id TEXT,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,decision_digest))`
  },
  {
    sql: 'CREATE INDEX workflow_decisions_candidate ON workflow_admission_decisions(tenant_id,candidate_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_production_releases(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,revision_id TEXT NOT NULL,revision_digest TEXT NOT NULL,channel TEXT NOT NULL,release_notes TEXT NOT NULL,rollout_constraints TEXT NOT NULL,environment_id TEXT NOT NULL,execution_mode TEXT,provider_id TEXT,external_route_ref TEXT,release_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,i18n TEXT,UNIQUE(tenant_id,workflow_id,revision_id,channel))`
  },
  {
    sql: 'CREATE INDEX workflow_releases_workflow ON workflow_production_releases(tenant_id,workflow_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_release_revocations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,release_id TEXT NOT NULL UNIQUE,reason_code TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL)`
  },
  {
    sql: `CREATE TABLE workflow_runtime_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,release_id TEXT NOT NULL UNIQUE,revision_id TEXT NOT NULL,revision_digest TEXT NOT NULL,deployment_revision_id TEXT NOT NULL,deployment_revision_digest TEXT NOT NULL,plan_digest TEXT NOT NULL,revision_digest_value TEXT NOT NULL,composition_revision_id TEXT NOT NULL,composition_revision_digest TEXT NOT NULL,created_at TEXT NOT NULL,plugin_resolution_digests TEXT NOT NULL,UNIQUE(tenant_id,revision_digest_value))`
  },
  {
    sql: 'CREATE INDEX workflow_runtime_revisions_workflow ON workflow_runtime_revisions(tenant_id,workflow_id,created_at)'
  },
  {
    sql: `CREATE TABLE workflow_plugin_resolutions(tenant_id TEXT NOT NULL,id TEXT NOT NULL,workflow_id TEXT NOT NULL,candidate_id TEXT NOT NULL,binding_id TEXT NOT NULL,provider_revision_id TEXT NOT NULL,snapshot TEXT NOT NULL,resolution_digest TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,candidate_id,binding_id),UNIQUE(tenant_id,resolution_digest))`
  },
  {
    sql: 'CREATE INDEX workflow_plugin_resolutions_candidate ON workflow_plugin_resolutions(tenant_id,candidate_id,binding_id)'
  },
  {
    sql: 'CREATE TABLE asset_authoring_i18n_backup(kind TEXT NOT NULL,id TEXT NOT NULL,original TEXT NOT NULL,PRIMARY KEY(kind,id))'
  }
];

export const sqliteWorkflowInstallationStatements: readonly EngineStatement[] = [
  {
    sql: `CREATE TABLE workflow_account_installations(id TEXT PRIMARY KEY,account_id TEXT,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,release_id TEXT NOT NULL,runtime_revision_id TEXT NOT NULL,runtime_revision_digest TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,owner_id TEXT,UNIQUE(account_id,workflow_id),UNIQUE(owner_id,workflow_id),CHECK((account_id IS NULL)<>(owner_id IS NULL)))`
  },
  {
    sql: 'CREATE INDEX workflow_account_installations_page ON workflow_account_installations(account_id,id)'
  },
  {
    sql: 'CREATE INDEX workflow_account_installations_owner_page ON workflow_account_installations(owner_id,id)'
  }
];
