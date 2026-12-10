import { assetLocalization, migrateAssetDocument } from '@keeco/contracts';
import { candidateWithValidatedSource, validateCandidateSourceCommit } from './candidate-source.js';
import { agentDerivationSourceSchema, type AgentDerivationSource } from './source-evidence.js';
import { PgAuthorizationAuditStore } from '@keeco/identity';
import { readServiceLicenseChain } from './service-license-delegation.js';
import {
  assertServiceLicenseAudit,
  assertServiceLicenseBinding,
  assertServiceLicenseReplacement,
  validateServiceLicense,
  validateServiceLicenseRevocation,
  type AgentServiceLicense,
  type AgentServiceLicenseRevocation
} from './service-license.js';
import {
  draftWithValidatedSource,
  initialDraftSourceEvidence,
  preserveDraftSource,
  type DraftConstructionSource
} from './source-evidence.js';
import {
  validateAgentCreationCommit,
  readAgentCreationEvidence,
  type AgentCreationEvidence
} from './creation-evidence.js';
import {
  assertWorkflowInstallationChange,
  workflowInstallationLimit,
  type WorkflowInstallationRecord,
  type WorkflowInstallationListOptions
} from './workflow-installation.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import {
  existingAdmissionRevision,
  prepareAdmissionCommit,
  type AdmissionCommit
} from './admission-commit.js';
import type { AgentAuthoringSnapshotRecord } from './agent-debug.js';
import type { CandidateConfigurationResolutionRecord } from './candidate-configuration.js';
import {
  decodeCandidateConfigurationSnapshot,
  encodeCandidateConfigurationSnapshot
} from './candidate-configuration.js';
import type {
  AdvanceConstructionCommand,
  ArtifactRevision,
  CandidateArtifactBinding,
  CandidateSourceBinding,
  CompleteConstructionCommand,
  ConstructionArtifactBinding,
  ConstructionConversionPersistence,
  ConstructionInput,
  ConstructionRun,
  ConstructionRunSummary,
  ConstructionStatus,
  ConstructionStepEvidence,
  RetryConstructionCommand,
  SourceKind,
  SourceSnapshot
} from './construction.js';
import {
  isTerminalConstructionStatus,
  marshalConstructionSource,
  unmarshalConstructionSource,
  validConstructionTransition
} from './construction.js';
import type {
  InstallationConfigurationBinding,
  InstallationDesiredConfigurationRecord
} from './installation-configuration.js';
import type {
  AdmissionDecisionRecord,
  AgentCandidateRecord,
  AgentInstallationRecord,
  AgentReleaseRecord,
  AgentReleaseRevocationRecord
} from './lifecycle.js';
import {
  compileNativeBuild,
  verifyNativeCandidate,
  type NativeBuildCommand,
  type NativeBuildResult
} from './native-build.js';
import {
  nativeConstructionRecords,
  replayNativeConstruction,
  type NativeConstructionCommand,
  type NativeConstructionResult
} from './native-construction.js';
import type {
  PluginDefinitionRecord,
  PluginProviderRevisionRecord,
  PluginResolutionRecord,
  WorkflowPluginResolutionRecord
} from './plugin-resolution.js';
import {
  decodeAgentDebugPluginSeal,
  decodePluginProviderRevisionSnapshot,
  decodePluginResolutionSnapshot,
  decodeWorkflowPluginResolutionSnapshot,
  encodeAgentDebugPluginSeal,
  encodePluginProviderRevisionSnapshot,
  encodePluginResolutionSnapshot,
  encodeWorkflowPluginResolutionSnapshot
} from './plugin-resolution.js';
import type { AgentSpec } from './spec.js';
import { fingerprintSpec } from './spec.js';
import { newRevocationId } from './lifecycle.js';
import type {
  AgentDeletionCounts,
  AgentDeletionSummary,
  AgentPlatformStore,
  AuthoringListOptions,
  WorkflowListOptions
} from './store.js';
import type {
  AgentDraftRecord,
  AgentRecord,
  AgentRevisionRecord,
  DraftEditorDocumentRecord,
  WorkflowDraftRecord,
  WorkflowEditorDocumentRecord,
  WorkflowRecord,
  WorkflowRevisionRecord
} from './types.js';
import { AgentPlatformError } from './types.js';
import type { ValidationEvidenceRecord } from './validation-evidence.js';
import {
  decodeValidationEvidenceSnapshot,
  encodeValidationEvidenceSnapshot
} from './validation-evidence.js';
import type { WorkflowDebugRuntimeRevisionRecord } from './workflow-debug.js';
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
import { fingerprintWorkflowSpec } from './workflow-spec.js';

interface AgentRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  name: string;
  bound_workflow_id: string | null;
  avatar_ref: string | null;
  a2a_disabled: boolean;
  version: string;
  idempotency_key: string | null;
  create_fingerprint: string | null;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface DraftRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  spec: AgentSpec;
  digest: string;
  version: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
  source_evidence?: unknown;
}

interface EditorRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  draft_id: string;
  document: DraftEditorDocumentRecord['document'];
  view_digest: string;
  view_version: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface RevisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  canonical_spec: AgentSpec;
  behavior_digest: string;
  revision_digest: string;
  candidate_id: string | null;
  decision_id: string | null;
  created_by: string;
  created_at: Date;
}

const toAgent = (row: AgentRow): AgentRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  ...assetLocalization({ name: row.name, i18n: row.i18n }),
  name: assetLocalization({ name: row.name }).name,
  boundWorkflowId: row.bound_workflow_id,
  avatarRef: row.avatar_ref,
  a2aDisabled: row.a2a_disabled,
  version: Number(row.version),
  idempotencyKey: row.idempotency_key,
  createFingerprint: row.create_fingerprint,
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toDraft = (row: DraftRow): AgentDraftRecord =>
  draftWithValidatedSource({
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    spec: row.spec,
    digest: row.digest,
    version: Number(row.version),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.source_evidence == null
      ? {}
      : { sourceEvidence: row.source_evidence as NonNullable<AgentDraftRecord['sourceEvidence']> })
  });

const toEditor = (row: EditorRow): DraftEditorDocumentRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  draftId: row.draft_id,
  document: row.document,
  viewDigest: row.view_digest,
  viewVersion: Number(row.view_version),
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toRevision = (row: RevisionRow): AgentRevisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  canonicalSpec: row.canonical_spec,
  behaviorDigest: row.behavior_digest,
  revisionDigest: row.revision_digest,
  candidateId: row.candidate_id,
  decisionId: row.decision_id,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface CandidateRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  canonical_spec: AgentSpec;
  behavior_digest: string;
  candidate_digest: string;
  compiler_version: string;
  required_suites: string[];
  created_by: string;
  created_at: Date;
  source_evidence?: unknown;
}

interface DecisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  candidate_id: string;
  candidate_digest: string;
  evidence_set_digest: string;
  waiver_set_digest: string;
  policy_revision: string;
  outcome: AdmissionDecisionRecord['outcome'];
  reason_codes: string[];
  decision_digest: string;
  attestation_key_id: string;
  attestation: string;
  supersedes_decision_id: string | null;
  created_by: string;
  created_at: Date;
}

interface ReleaseRow extends QueryResultRow {
  i18n?: import('@keeco/contracts').AssetI18n;
  id: string;
  tenant_id: string;
  agent_id: string;
  revision_id: string;
  revision_digest: string;
  channel: AgentReleaseRecord['channel'];
  audience: AgentReleaseRecord['audience'];
  release_notes: string;
  rollout_constraints: string[];
  release_digest: string;
  created_by: string;
  created_at: Date;
}

interface RevocationRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  release_id: string;
  reason_code: string;
  created_by: string;
  created_at: Date;
}

interface InstallationRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  release_id: string;
  status: AgentInstallationRecord['status'];
  version: string;
  installed_by: string;
  created_at: Date;
  updated_at: Date;
  uninstalled_at: Date | null;
}

const toCandidate = (row: CandidateRow): AgentCandidateRecord =>
  candidateWithValidatedSource({
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    canonicalSpec: row.canonical_spec,
    behaviorDigest: row.behavior_digest,
    candidateDigest: row.candidate_digest,
    compilerVersion: row.compiler_version,
    requiredSuites: row.required_suites,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.source_evidence == null
      ? {}
      : {
          sourceEvidence: row.source_evidence as NonNullable<AgentCandidateRecord['sourceEvidence']>
        })
  });

const toDecision = (row: DecisionRow): AdmissionDecisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  candidateId: row.candidate_id,
  candidateDigest: row.candidate_digest,
  evidenceSetDigest: row.evidence_set_digest,
  waiverSetDigest: row.waiver_set_digest,
  policyRevision: row.policy_revision,
  outcome: row.outcome,
  reasonCodes: row.reason_codes,
  decisionDigest: row.decision_digest,
  attestationKeyId: row.attestation_key_id,
  attestation: row.attestation,
  supersedesDecisionId: row.supersedes_decision_id,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toRelease = (row: ReleaseRow): AgentReleaseRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  revisionId: row.revision_id,
  revisionDigest: row.revision_digest,
  channel: row.channel,
  audience: row.audience,
  releaseNotes: row.release_notes,
  ...(row.i18n ? { i18n: row.i18n } : {}),
  rolloutConstraints: row.rollout_constraints,
  releaseDigest: row.release_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toRevocation = (row: RevocationRow): AgentReleaseRevocationRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  releaseId: row.release_id,
  reasonCode: row.reason_code,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toInstallation = (row: InstallationRow): AgentInstallationRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  releaseId: row.release_id,
  status: row.status,
  version: Number(row.version),
  installedBy: row.installed_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  uninstalledAt: row.uninstalled_at
});

/** PostgreSQL adapter: create trio in one transaction, CAS via WHERE version. */
const workflowInstallationColumns = `id, account_id AS "accountId", tenant_id AS "tenantId", workflow_id AS "workflowId", release_id AS "releaseId", runtime_revision_id AS "runtimeRevisionId", runtime_revision_digest AS "runtimeRevisionDigest", status, version, created_at AS "createdAt", updated_at AS "updatedAt"`;

export class PgAgentPlatformStore implements AgentPlatformStore {
  async getWorkflowInstallation(
    accountId: string,
    id: string
  ): Promise<WorkflowInstallationRecord | null> {
    return (
      (
        await this.pool.query<WorkflowInstallationRecord & QueryResultRow>(
          `SELECT ${workflowInstallationColumns} FROM workflow_account_installations WHERE account_id=$1 AND id=$2`,
          [accountId, id]
        )
      ).rows[0] ?? null
    );
  }
  async listWorkflowInstallations(
    accountId: string,
    options: WorkflowInstallationListOptions = {}
  ): Promise<WorkflowInstallationRecord[]> {
    const limit = workflowInstallationLimit(options);
    return (
      await this.pool.query<WorkflowInstallationRecord & QueryResultRow>(
        `SELECT ${workflowInstallationColumns} FROM workflow_account_installations WHERE account_id=$1 AND ($2::text IS NULL OR id<$2) AND ($3::boolean OR status='installed') ORDER BY id DESC LIMIT $4`,
        [accountId, options.beforeId ?? null, options.includeRemoved ?? false, limit]
      )
    ).rows;
  }
  async putWorkflowInstallation(
    row: WorkflowInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    if (!row.accountId) throw new AgentPlatformError('agent_invalid', 'Cloud account required');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const previous =
        (
          await client.query<WorkflowInstallationRecord & QueryResultRow>(
            `SELECT ${workflowInstallationColumns} FROM workflow_account_installations WHERE account_id=$1 AND workflow_id=$2 FOR UPDATE`,
            [row.accountId, row.workflowId]
          )
        ).rows[0] ?? null;
      assertWorkflowInstallationChange(previous, row, expectedVersion);
      if (expectedVersion === null) {
        await client.query(
          `INSERT INTO workflow_account_installations(id,account_id,tenant_id,workflow_id,release_id,runtime_revision_id,runtime_revision_digest,status,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            row.id,
            row.accountId,
            row.tenantId,
            row.workflowId,
            row.releaseId,
            row.runtimeRevisionId,
            row.runtimeRevisionDigest,
            row.status,
            row.version,
            row.createdAt,
            row.updatedAt
          ]
        );
      } else {
        const changed = await client.query(
          `UPDATE workflow_account_installations SET release_id=$1,runtime_revision_id=$2,runtime_revision_digest=$3,status=$4,version=$5,updated_at=$6 WHERE id=$7 AND account_id=$8 AND version=$9`,
          [
            row.releaseId,
            row.runtimeRevisionId,
            row.runtimeRevisionDigest,
            row.status,
            row.version,
            row.updatedAt,
            row.id,
            row.accountId,
            expectedVersion
          ]
        );
        if (changed.rowCount !== 1)
          throw new AgentPlatformError(
            'workflow_installation_conflict',
            'Workflow installation changed'
          );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((error as { code?: string }).code === '23505')
        throw new AgentPlatformError(
          'workflow_installation_conflict',
          'Workflow installation already exists'
        );
      throw error;
    } finally {
      client.release();
    }
  }
  constructor(private readonly pool: Pool) {}
  private async lockServiceLicenseParents(client: PoolClient, record: AgentServiceLicense) {
    if (!record.parent) return;
    await readServiceLicenseChain(
      {
        getServiceLicense: async (tenantId, id) => {
          // Revocation and replacement hold FOR UPDATE on these same immutable rows.
          const row = (
            await client.query(
              'SELECT * FROM agent_service_licenses WHERE tenant_id=$1 AND id=$2 FOR SHARE',
              [tenantId, id]
            )
          ).rows[0];
          if (!row) return null;
          const license = validateServiceLicense(row.payload);
          if (
            license.id !== id ||
            license.scope.tenantId !== tenantId ||
            license.scope.userId !== row.user_id ||
            license.agentId !== row.agent_id ||
            license.idempotencyKey !== row.idempotency_key
          )
            throw new AgentPlatformError('agent_service_license_invalid', 'License index mismatch');
          return license;
        },
        getServiceLicenseRevocation: async (tenantId, licenseId) => {
          const row = (
            await client.query(
              'SELECT payload FROM agent_service_license_revocations WHERE tenant_id=$1 AND license_id=$2',
              [tenantId, licenseId]
            )
          ).rows[0];
          if (!row) return null;
          const receipt = validateServiceLicenseRevocation(row.payload);
          if (receipt.scope.tenantId !== tenantId || receipt.licenseId !== licenseId)
            throw new AgentPlatformError(
              'agent_service_license_invalid',
              'Revocation index mismatch'
            );
          return receipt;
        }
      },
      record,
      new Date(),
      { checkLeafTime: false, checkLeafReplacement: false, allowLeafRevoked: true }
    );
  }
  async replaceServiceLicense(
    raw: AgentServiceLicense,
    rawRevocation: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    const revocation = validateServiceLicenseRevocation(rawRevocation);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The same predecessor lock is held by ordinary revocation. A losing update
      // cannot insert a new license after another command has consumed it.
      const row = (
        await client.query(
          'SELECT * FROM agent_service_licenses WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [record.scope.tenantId, revocation.licenseId]
        )
      ).rows[0];
      const old = row ? validateServiceLicense(row.payload) : null;
      if (
        old &&
        (old.id !== row.id ||
          old.scope.tenantId !== row.tenant_id ||
          old.scope.userId !== row.user_id ||
          old.agentId !== row.agent_id ||
          old.idempotencyKey !== row.idempotency_key)
      )
        throw new AgentPlatformError('agent_service_license_invalid', 'License index mismatch');
      assertServiceLicenseReplacement(old, record, revocation);
      const audit = await new PgAuthorizationAuditStore(client).readDecision(
        record.scope,
        record.decisionId
      );
      assertServiceLicenseAudit(record, audit);
      assertServiceLicenseAudit(revocation, audit);
      await this.lockServiceLicenseParents(client, record);
      const prior = (
        await client.query(
          'SELECT payload FROM agent_service_license_revocations WHERE tenant_id=$1 AND license_id=$2',
          [record.scope.tenantId, revocation.licenseId]
        )
      ).rows[0];
      const existingRow = (
        await client.query(
          'SELECT payload FROM agent_service_licenses WHERE tenant_id=$1 AND idempotency_key=$2',
          [record.scope.tenantId, record.idempotencyKey]
        )
      ).rows[0];
      if (existingRow) {
        const existing = validateServiceLicense(existingRow.payload);
        if (
          existing.scope.tenantId !== record.scope.tenantId ||
          existing.idempotencyKey !== record.idempotencyKey ||
          existing.commandDigest !== record.commandDigest
        )
          throw new AgentPlatformError(
            'agent_service_license_conflict',
            'License idempotency conflict'
          );
        assertServiceLicenseReplacement(
          old,
          existing,
          prior ? validateServiceLicenseRevocation(prior.payload) : null
        );
        await client.query('COMMIT');
        return existing;
      }
      if (prior)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License was already revoked or replaced'
        );
      const source = (
        await client.query<CandidateRow>(
          'SELECT * FROM agent_candidates WHERE tenant_id=$1 AND id=$2 FOR SHARE',
          [record.scope.tenantId, record.candidateId]
        )
      ).rows[0];
      const root = (
        await client.query(
          'SELECT payload FROM agent_creation_evidence WHERE tenant_id=$1 AND agent_id=$2 FOR SHARE',
          [record.scope.tenantId, record.agentId]
        )
      ).rows[0];
      assertServiceLicenseBinding(
        record,
        source ? toCandidate(source) : null,
        root ? readAgentCreationEvidence(root.payload, record.scope.tenantId, record.agentId) : null
      );
      const inserted = await client.query(
        'INSERT INTO agent_service_licenses(id,tenant_id,user_id,agent_id,idempotency_key,payload) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(tenant_id,idempotency_key) DO NOTHING RETURNING id',
        [
          record.id,
          record.scope.tenantId,
          record.scope.userId,
          record.agentId,
          record.idempotencyKey,
          JSON.stringify(record)
        ]
      );
      if (!inserted.rowCount)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License idempotency conflict'
        );
      await client.query(
        'INSERT INTO agent_service_license_revocations(id,tenant_id,user_id,license_id,payload) VALUES($1,$2,$3,$4,$5::jsonb)',
        [
          revocation.id,
          revocation.scope.tenantId,
          revocation.scope.userId,
          revocation.licenseId,
          JSON.stringify(revocation)
        ]
      );
      await client.query('COMMIT');
      return record;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async insertServiceLicense(raw: AgentServiceLicense): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    if (record.supersedes)
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Replacement requires an atomic receipt'
      );
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.lockServiceLicenseParents(client, record);
      const source = (
        await client.query<CandidateRow>(
          'SELECT * FROM agent_candidates WHERE tenant_id=$1 AND id=$2 FOR SHARE',
          [record.scope.tenantId, record.candidateId]
        )
      ).rows[0];
      const root = (
        await client.query(
          'SELECT payload FROM agent_creation_evidence WHERE tenant_id=$1 AND agent_id=$2 FOR SHARE',
          [record.scope.tenantId, record.agentId]
        )
      ).rows[0];
      assertServiceLicenseBinding(
        record,
        source ? toCandidate(source) : null,
        root ? readAgentCreationEvidence(root.payload, record.scope.tenantId, record.agentId) : null
      );
      assertServiceLicenseAudit(
        record,
        await new PgAuthorizationAuditStore(client).readDecision(record.scope, record.decisionId)
      );
      const result = await client.query(
        'INSERT INTO agent_service_licenses(id,tenant_id,user_id,agent_id,idempotency_key,payload) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(tenant_id,idempotency_key) DO NOTHING RETURNING id',
        [
          record.id,
          record.scope.tenantId,
          record.scope.userId,
          record.agentId,
          record.idempotencyKey,
          JSON.stringify(record)
        ]
      );
      if (!result.rowCount) {
        const row = (
          await client.query(
            'SELECT payload FROM agent_service_licenses WHERE tenant_id=$1 AND idempotency_key=$2',
            [record.scope.tenantId, record.idempotencyKey]
          )
        ).rows[0];
        const existing = validateServiceLicense(row?.payload);
        if (existing.commandDigest !== record.commandDigest)
          throw new AgentPlatformError(
            'agent_service_license_conflict',
            'License idempotency conflict'
          );
        await client.query('COMMIT');
        return existing;
      }
      await client.query('COMMIT');
      return record;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async getServiceLicense(tenantId: string, id: string): Promise<AgentServiceLicense | null> {
    const row = (
      await this.pool.query('SELECT * FROM agent_service_licenses WHERE tenant_id=$1 AND id=$2', [
        tenantId,
        id
      ])
    ).rows[0];
    if (!row) return null;
    const result = validateServiceLicense(row.payload);
    if (
      result.id !== id ||
      result.scope.tenantId !== tenantId ||
      result.scope.userId !== row.user_id ||
      result.agentId !== row.agent_id ||
      result.idempotencyKey !== row.idempotency_key
    )
      throw new AgentPlatformError('agent_service_license_invalid', 'License index mismatch');
    return result;
  }
  async findServiceLicenseByKey(
    tenantId: string,
    key: string
  ): Promise<AgentServiceLicense | null> {
    const row = (
      await this.pool.query(
        'SELECT id FROM agent_service_licenses WHERE tenant_id=$1 AND idempotency_key=$2',
        [tenantId, key]
      )
    ).rows[0];
    const result = row ? await this.getServiceLicense(tenantId, row.id) : null;
    if (result && result.idempotencyKey !== key)
      throw new AgentPlatformError('agent_service_license_invalid', 'License key mismatch');
    return result;
  }
  async insertServiceLicenseRevocation(
    raw: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicenseRevocation> {
    const record = validateServiceLicenseRevocation(raw);
    if (record.replacement)
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Replacement requires an atomic receipt'
      );
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = (
        await client.query(
          'SELECT payload FROM agent_service_licenses WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [record.scope.tenantId, record.licenseId]
        )
      ).rows[0];
      const license = row ? validateServiceLicense(row.payload) : null;
      if (
        !license ||
        license.contentDigest !== record.licenseDigest ||
        license.scope.userId !== record.scope.userId
      )
        throw new AgentPlatformError(
          'agent_service_license_invalid',
          'Revocation does not bind the license'
        );
      assertServiceLicenseAudit(
        record,
        await new PgAuthorizationAuditStore(client).readDecision(record.scope, record.decisionId)
      );
      const inserted = await client.query(
        'INSERT INTO agent_service_license_revocations(id,tenant_id,user_id,license_id,payload) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(tenant_id,license_id) DO NOTHING RETURNING id',
        [
          record.id,
          record.scope.tenantId,
          record.scope.userId,
          record.licenseId,
          JSON.stringify(record)
        ]
      );
      const existing = !inserted.rowCount
        ? validateServiceLicenseRevocation(
            (
              await client.query(
                'SELECT payload FROM agent_service_license_revocations WHERE tenant_id=$1 AND license_id=$2',
                [record.scope.tenantId, record.licenseId]
              )
            ).rows[0]?.payload
          )
        : record;
      await client.query('COMMIT');
      return existing;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async getServiceLicenseRevocation(
    tenantId: string,
    licenseId: string
  ): Promise<AgentServiceLicenseRevocation | null> {
    const row = (
      await this.pool.query(
        'SELECT * FROM agent_service_license_revocations WHERE tenant_id=$1 AND license_id=$2',
        [tenantId, licenseId]
      )
    ).rows[0];
    if (!row) return null;
    const record = validateServiceLicenseRevocation(row.payload);
    if (
      record.scope.tenantId !== tenantId ||
      record.licenseId !== licenseId ||
      record.id !== row.id ||
      record.scope.userId !== row.user_id
    )
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'License revocation index mismatch'
      );
    return record;
  }

  async createAgent(
    agent: AgentRecord,
    draft: AgentDraftRecord,
    editor: DraftEditorDocumentRecord,
    creation?: AgentCreationEvidence,
    upstream?: AgentDerivationSource
  ): Promise<void> {
    agent = structuredClone(agent);
    draft = structuredClone(draft);
    editor = structuredClone(editor);
    const evidence = creation ? validateAgentCreationCommit(agent, draft, editor, creation) : null;
    const reference = upstream ? agentDerivationSourceSchema.parse(upstream) : undefined;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const source = reference
        ? (
            await client.query<CandidateRow>(
              'SELECT * FROM agent_candidates WHERE tenant_id=$1 AND id=$2 FOR SHARE',
              [agent.tenantId, reference.id]
            )
          ).rows[0]
        : undefined;
      const candidate = source ? toCandidate(source) : undefined;
      if (reference && (!candidate || candidate.candidateDigest !== reference.digest))
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Upstream candidate changed or is missing'
        );
      const sourceEvidence = initialDraftSourceEvidence(draft, evidence, candidate);
      await client.query(
        `INSERT INTO agents (id, tenant_id, name, bound_workflow_id, avatar_ref, a2a_disabled, version,
           idempotency_key, create_fingerprint, created_by, updated_by, created_at, updated_at, i18n)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
        [
          agent.id,
          agent.tenantId,
          JSON.stringify(agent.name),
          agent.boundWorkflowId,
          agent.avatarRef,
          agent.a2aDisabled,
          agent.version,
          agent.idempotencyKey,
          agent.createFingerprint,
          agent.createdBy,
          agent.updatedBy,
          agent.createdAt,
          agent.updatedAt,
          JSON.stringify(agent.i18n ?? { defaultLocale: 'zh-CN', translations: {} })
        ]
      );
      await client.query(
        `INSERT INTO agent_drafts (id, tenant_id, agent_id, spec, digest, version,
           created_by, updated_by, created_at, updated_at, source_evidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
        [
          draft.id,
          draft.tenantId,
          draft.agentId,
          JSON.stringify(draft.spec),
          draft.digest,
          draft.version,
          draft.createdBy,
          draft.updatedBy,
          draft.createdAt,
          draft.updatedAt,
          JSON.stringify(sourceEvidence)
        ]
      );
      await client.query(
        `INSERT INTO agent_editor_documents (id, tenant_id, agent_id, draft_id, document,
           view_digest, view_version, created_by, updated_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          editor.id,
          editor.tenantId,
          editor.agentId,
          editor.draftId,
          JSON.stringify(editor.document),
          editor.viewDigest,
          editor.viewVersion,
          editor.createdBy,
          editor.updatedBy,
          editor.createdAt,
          editor.updatedAt
        ]
      );
      if (evidence)
        await client.query(
          'INSERT INTO agent_creation_evidence (id,tenant_id,agent_id,user_id,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',
          [
            evidence.id,
            evidence.scope.tenantId,
            evidence.agentId,
            evidence.scope.userId,
            JSON.stringify(evidence)
          ]
        );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      const conflict = error as { code?: string; constraint?: string };
      if (
        conflict.code === '23505' &&
        conflict.constraint === 'agents_tenant_id_idempotency_key_key'
      )
        throw new AgentPlatformError('agent_idempotency_conflict', 'Creation key already exists');
      throw error;
    } finally {
      client.release();
    }
  }

  async getAgent(tenantId: string, id: string): Promise<AgentRecord | null> {
    const result = await this.pool.query<AgentRow>(
      'SELECT * FROM agents WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toAgent(row) : null;
  }

  async getCreationEvidence(
    tenantId: string,
    agentId: string
  ): Promise<AgentCreationEvidence | null> {
    const result = await this.pool.query<{ payload: unknown }>(
      'SELECT payload FROM agent_creation_evidence WHERE tenant_id=$1 AND agent_id=$2',
      [tenantId, agentId]
    );
    const value = result.rows[0];
    return value ? readAgentCreationEvidence(value.payload, tenantId, agentId) : null;
  }

  async findAgentByIdempotencyKey(tenantId: string, key: string): Promise<AgentRecord | null> {
    const result = await this.pool.query<AgentRow>(
      'SELECT * FROM agents WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, key]
    );
    const row = result.rows[0];
    return row ? toAgent(row) : null;
  }

  async listAgents(tenantId: string, options: AuthoringListOptions = {}): Promise<AgentRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const result = await this.pool.query<AgentRow>(
      `SELECT * FROM agents WHERE tenant_id = $1
       AND ($3::text IS NULL OR created_by = $3)
       AND ($4::text IS NULL OR id < $4)
       ORDER BY ${options.order === 'id' ? 'id DESC' : 'updated_at DESC, id DESC'} LIMIT $2`,
      [tenantId, limit, options.createdBy ?? null, options.beforeId ?? null]
    );
    return result.rows.map(toAgent);
  }

  async previewAgentDeletion(tenantId: string, agentId: string): Promise<AgentDeletionCounts> {
    const result = await this.pool.query<Record<string, unknown>>(
      `SELECT
         (SELECT count(*) FROM agent_releases WHERE tenant_id=$1 AND agent_id=$2) AS releases,
         (SELECT count(*) FROM agent_installations WHERE tenant_id=$1 AND agent_id=$2) AS installations,
         (SELECT count(*) FROM agent_candidates WHERE tenant_id=$1 AND agent_id=$2) AS candidates,
         (SELECT count(*) FROM agent_construction_runs WHERE tenant_id=$1 AND agent_id=$2) AS construction_runs,
         (SELECT count(*) FROM agent_revisions WHERE tenant_id=$1 AND agent_id=$2) AS revisions`,
      [tenantId, agentId]
    );
    const row = result.rows[0] ?? {};
    return {
      releases: Number(row['releases'] ?? 0),
      installations: Number(row['installations'] ?? 0),
      candidates: Number(row['candidates'] ?? 0),
      constructionRuns: Number(row['construction_runs'] ?? 0),
      revisions: Number(row['revisions'] ?? 0)
    };
  }

  async deleteAgent(
    tenantId: string,
    agentId: string,
    input: { actor: string; reasonCode: string }
  ): Promise<AgentDeletionSummary> {
    const actor = input.actor.trim();
    const reasonCode = input.reasonCode.trim();
    if (actor === '' || reasonCode === '' || reasonCode.length > 128)
      throw new AgentPlatformError('agent_invalid', 'actor and reasonCode are required');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const counts = (
        await client.query<Record<string, unknown>>(
          `SELECT
             (SELECT count(*) FROM agent_releases WHERE tenant_id=$1 AND agent_id=$2) AS releases,
             (SELECT count(*) FROM agent_installations WHERE tenant_id=$1 AND agent_id=$2) AS installations,
             (SELECT count(*) FROM agent_candidates WHERE tenant_id=$1 AND agent_id=$2) AS candidates,
             (SELECT count(*) FROM agent_construction_runs WHERE tenant_id=$1 AND agent_id=$2) AS construction_runs,
             (SELECT count(*) FROM agent_revisions WHERE tenant_id=$1 AND agent_id=$2) AS revisions`,
          [tenantId, agentId]
        )
      ).rows[0]!;
      const revoked = (
        await client.query<{ id: string }>(
          `SELECT r.id FROM agent_releases r
           WHERE r.tenant_id=$1 AND r.agent_id=$2
             AND NOT EXISTS (SELECT 1 FROM agent_release_revocations v
                             WHERE v.tenant_id=r.tenant_id AND v.release_id=r.id)
           FOR UPDATE`,
          [tenantId, agentId]
        )
      ).rows;
      for (const release of revoked)
        await client.query(
          `INSERT INTO agent_release_revocations
             (id, tenant_id, agent_id, release_id, reason_code, created_by)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [newRevocationId(), tenantId, agentId, release.id, reasonCode, actor]
        );
      // Uninstall before the installation row disappears (legacy tombstone semantics).
      const uninstalled = await client.query(
        `UPDATE agent_installations
         SET status='uninstalled', version=version+1, updated_at=now(), uninstalled_at=now()
         WHERE tenant_id=$1 AND agent_id=$2 AND status='installed'`,
        [tenantId, agentId]
      );
      // Ordinary sessions opened to review this draft lose their target first.
      await client.query(
        `UPDATE sessions SET authoring_agent_id=NULL, authoring_draft_version=NULL
         WHERE authoring_agent_id=$2 AND tenant_id=$1`,
        [tenantId, agentId]
      );
      const runIds = `SELECT id FROM agent_construction_runs WHERE tenant_id=$1 AND agent_id=$2`;
      const installationIds = `SELECT id FROM agent_installations WHERE tenant_id=$1 AND agent_id=$2`;
      const deletes: [string, unknown[]][] = [
        [
          `DELETE FROM agent_installation_configurations WHERE tenant_id=$1 AND installation_id IN (${installationIds})`,
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_evidence WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        ['DELETE FROM plugin_resolutions WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        [
          'DELETE FROM agent_candidate_configuration_resolutions WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_release_revocations WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_installations WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        ['DELETE FROM agent_releases WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        [
          'DELETE FROM agent_admission_decisions WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_candidate_artifacts WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_artifacts WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_candidate_sources WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_artifact_revisions WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          `DELETE FROM agent_construction_step_evidence WHERE tenant_id=$1 AND run_id IN (${runIds})`,
          [tenantId, agentId]
        ],
        [
          `DELETE FROM agent_construction_resolution_items WHERE tenant_id=$1 AND run_id IN (${runIds})`,
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_outputs WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_inputs WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_runs WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_source_snapshots WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_authoring_snapshots WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_debug_runtime_revisions WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_runtime_package_drafts WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_candidates WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        ['DELETE FROM agent_revisions WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        ['DELETE FROM agent_drafts WHERE tenant_id=$1 AND agent_id=$2', [tenantId, agentId]],
        [
          'DELETE FROM agent_editor_documents WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_creation_evidence WHERE tenant_id=$1 AND agent_id=$2',
          [tenantId, agentId]
        ],
        ['DELETE FROM agents WHERE tenant_id=$1 AND id=$2', [tenantId, agentId]]
      ];
      for (const [sql, params] of deletes) await client.query(sql, params);
      await client.query('COMMIT');
      return {
        releases: Number(counts['releases'] ?? 0),
        installations: Number(counts['installations'] ?? 0),
        candidates: Number(counts['candidates'] ?? 0),
        constructionRuns: Number(counts['construction_runs'] ?? 0),
        revisions: Number(counts['revisions'] ?? 0),
        revokedReleases: revoked.length,
        uninstalledInstallations: uninstalled.rowCount ?? 0
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async migrateDraftText(
    kind: 'agent' | 'workflow',
    tenantId: string,
    ownerId: string
  ): Promise<void> {
    const table = kind === 'agent' ? 'agent_drafts' : 'workflow_drafts';
    const ownerColumn = kind === 'agent' ? 'agent_id' : 'workflow_id';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = (
        await client.query(
          'SELECT * FROM ' + table + ' WHERE tenant_id=$1 AND ' + ownerColumn + '=$2 FOR UPDATE',
          [tenantId, ownerId]
        )
      ).rows[0];
      if (row) {
        const spec = migrateAssetDocument(row.spec);
        if (!isDeepStrictEqual(spec, row.spec)) {
          const digest =
            kind === 'agent'
              ? fingerprintSpec(spec as AgentSpec).digest
              : fingerprintWorkflowSpec(spec as WorkflowSpec).digest;
          await client.query(
            'INSERT INTO asset_authoring_i18n_backup(kind, id, original) VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING',
            [kind, row.id, JSON.stringify(row)]
          );
          if (kind === 'agent') {
            const current = toDraft(row as DraftRow);
            await this.writeDraft(
              client,
              {
                ...current,
                spec: spec as AgentSpec,
                digest,
                version: current.version + 1
              },
              current.version
            );
          } else {
            await client.query(
              'UPDATE ' + table + ' SET spec=$1::jsonb,digest=$2,version=version+1 WHERE id=$3',
              [JSON.stringify(spec), digest, row.id]
            );
          }
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getDraft(
    tenantId: string,
    agentId: string,
    options?: { client: PoolClient; lock: 'share' }
  ): Promise<AgentDraftRecord | null> {
    if (!options) await this.migrateDraftText('agent', tenantId, agentId);
    const result = await (options?.client ?? this.pool).query<DraftRow>(
      `SELECT * FROM agent_drafts WHERE tenant_id = $1 AND agent_id = $2${options ? ' FOR SHARE' : ''}`,
      [tenantId, agentId]
    );
    const row = result.rows[0];
    return row ? toDraft(row) : null;
  }

  async saveDraft(
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: DraftConstructionSource
  ): Promise<void> {
    draft = structuredClone(draft);
    source = source ? structuredClone(source) : undefined;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.writeDraft(client, draft, expectedVersion, source);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async writeDraft(
    client: PoolClient,
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: DraftConstructionSource
  ): Promise<void> {
    const rows = await client.query<DraftRow>(
      'SELECT * FROM agent_drafts WHERE tenant_id=$1 AND agent_id=$2 FOR UPDATE',
      [draft.tenantId, draft.agentId]
    );
    const row = rows.rows[0];
    if (!row) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    const current = toDraft(row);
    if (current.version !== expectedVersion)
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected draft version ${expectedVersion}, current is ${current.version}`
      );
    let construction: Parameters<typeof preserveDraftSource>[2];
    if (source) {
      const runs = await client.query<ConstructionRunRow>(
        'SELECT * FROM agent_construction_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [draft.tenantId, source.runId]
      );
      const inputs = await client.query<ConstructionInputRow>(
        'SELECT * FROM agent_construction_inputs WHERE tenant_id=$1 AND run_id=$2 FOR SHARE',
        [draft.tenantId, source.runId]
      );
      if (!runs.rows[0] || !inputs.rows[0])
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Construction source is missing'
        );
      construction = {
        reference: source,
        run: toConstructionRun(runs.rows[0]),
        input: toConstructionInput(inputs.rows[0])
      };
    }
    const stored = preserveDraftSource(current, draft, construction);
    await client.query(
      `UPDATE agent_drafts SET spec = $1, digest = $2, version = $3,
         updated_by = $4, updated_at = $5, source_evidence = $9::jsonb
       WHERE tenant_id = $6 AND agent_id = $7 AND version = $8`,
      [
        JSON.stringify(draft.spec),
        draft.digest,
        draft.version,
        draft.updatedBy,
        draft.updatedAt,
        draft.tenantId,
        draft.agentId,
        expectedVersion,
        stored.sourceEvidence ? JSON.stringify(stored.sourceEvidence) : null
      ]
    );
  }

  async saveDraftWithAgent(
    draft: AgentDraftRecord,
    expectedDraftVersion: number,
    agent: AgentRecord,
    expectedAgentVersion: number
  ): Promise<void> {
    draft = structuredClone(draft);
    agent = structuredClone(agent);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.writeDraft(client, draft, expectedDraftVersion);
      const agentResult = await client.query(
        `UPDATE agents SET bound_workflow_id = $1, avatar_ref = $2, a2a_disabled = $3, version = $4,
           updated_by = $5, updated_at = $6
         WHERE tenant_id = $7 AND id = $8 AND version = $9`,
        [
          agent.boundWorkflowId,
          agent.avatarRef,
          agent.a2aDisabled,
          agent.version,
          agent.updatedBy,
          agent.updatedAt,
          agent.tenantId,
          agent.id,
          expectedAgentVersion
        ]
      );
      if (agentResult.rowCount === 0) {
        const current = await this.getAgent(agent.tenantId, agent.id);
        throw current
          ? new AgentPlatformError(
              'agent_version_conflict',
              `expected agent version ${expectedAgentVersion}, current is ${current.version}`
            )
          : new AgentPlatformError('agent_not_found', 'agent not found');
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getEditorDocument(
    tenantId: string,
    agentId: string
  ): Promise<DraftEditorDocumentRecord | null> {
    const result = await this.pool.query<EditorRow>(
      'SELECT * FROM agent_editor_documents WHERE tenant_id = $1 AND agent_id = $2',
      [tenantId, agentId]
    );
    const row = result.rows[0];
    return row ? toEditor(row) : null;
  }

  async saveEditorDocument(
    document: DraftEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE agent_editor_documents SET document = $1, view_digest = $2, view_version = $3,
         updated_by = $4, updated_at = $5
       WHERE tenant_id = $6 AND agent_id = $7 AND view_version = $8`,
      [
        JSON.stringify(document.document),
        document.viewDigest,
        document.viewVersion,
        document.updatedBy,
        document.updatedAt,
        document.tenantId,
        document.agentId,
        expectedViewVersion
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getEditorDocument(document.tenantId, document.agentId);
      if (!current)
        throw new AgentPlatformError(
          'agent_editor_document_not_found',
          'editor document not found'
        );
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected view version ${expectedViewVersion}, current is ${current.viewVersion}`
      );
    }
  }

  async insertRevision(revision: AgentRevisionRecord): Promise<void> {
    await this.writeRevision(this.pool, revision);
  }

  private async writeRevision(
    connection: Pool | PoolClient,
    revision: AgentRevisionRecord
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_revisions (id, tenant_id, agent_id, canonical_spec, behavior_digest,
         revision_digest, candidate_id, decision_id, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        revision.id,
        revision.tenantId,
        revision.agentId,
        JSON.stringify(revision.canonicalSpec),
        revision.behaviorDigest,
        revision.revisionDigest,
        revision.candidateId,
        revision.decisionId,
        revision.createdBy,
        revision.createdAt
      ]
    );
  }

  async getRevision(tenantId: string, id: string): Promise<AgentRevisionRecord | null> {
    const result = await this.pool.query<RevisionRow>(
      'SELECT * FROM agent_revisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toRevision(row) : null;
  }

  async listRevisions(
    tenantId: string,
    agentId: string,
    options: { limit?: number } = {}
  ): Promise<AgentRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const result = await this.pool.query<RevisionRow>(
      `SELECT * FROM agent_revisions WHERE tenant_id = $1 AND agent_id = $2
       ORDER BY created_at DESC LIMIT $3`,
      [tenantId, agentId, limit]
    );
    return result.rows.map(toRevision);
  }

  async commitNativeBuild(command: NativeBuildCommand): Promise<NativeBuildResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { candidate, artifact, replayed } = await this.writeNativeBuild(client, command);
      await client.query('COMMIT');
      return { candidate, artifact, replayed };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async writeNativeBuild(
    client: PoolClient,
    command: NativeBuildCommand
  ): Promise<NativeBuildResult & { draft: AgentDraftRecord }> {
    const drafts = await client.query<DraftRow>(
      'SELECT * FROM agent_drafts WHERE tenant_id=$1 AND agent_id=$2 FOR UPDATE',
      [command.tenantId, command.agentId]
    );
    const draft = drafts.rows[0];
    if (!draft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    const built = compileNativeBuild(toDraft(draft), command);
    const { revision: artifact } = await this.writeArtifactRevision(client, built.artifact);
    const existing = await client.query<CandidateRow>(
      'SELECT * FROM agent_candidates WHERE tenant_id=$1 AND agent_id=$2 AND candidate_digest=$3',
      [command.tenantId, command.agentId, built.candidate.candidateDigest]
    );
    const row = existing.rows[0];
    const candidate = row ? toCandidate(row) : built.candidate;
    verifyNativeCandidate(candidate, artifact);
    if (!row) await this.writeCandidate(client, candidate);
    await client.query(
      `INSERT INTO agent_candidate_artifacts(tenant_id, candidate_id, agent_id, artifact_revision_id, artifact_revision_digest, created_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,candidate_id) DO NOTHING`,
      [
        command.tenantId,
        candidate.id,
        command.agentId,
        artifact.id,
        artifact.revisionDigest,
        command.now
      ]
    );
    const bindings = await client.query<{
      artifact_revision_id: string;
      artifact_revision_digest: string;
    }>(
      'SELECT artifact_revision_id,artifact_revision_digest FROM agent_candidate_artifacts WHERE tenant_id=$1 AND candidate_id=$2',
      [command.tenantId, candidate.id]
    );
    if (
      bindings.rows[0]?.artifact_revision_id !== artifact.id ||
      bindings.rows[0]?.artifact_revision_digest !== artifact.revisionDigest
    )
      throw new AgentPlatformError(
        'native_artifact_invalid',
        'candidate artifact binding conflicts'
      );
    return { candidate, artifact, replayed: row !== undefined, draft: toDraft(draft) };
  }

  async commitNativeConstruction(
    command: NativeConstructionCommand
  ): Promise<NativeConstructionResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Scope the request key to the same uniqueness boundary as construction.
      // Serialize before reading either replay or draft; rollback leaves no job.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify(['native-construction', command.tenantId, command.idempotencyKey])
      ]);
      const prior = await client.query<ConstructionRunRow>(
        'SELECT * FROM agent_construction_runs WHERE tenant_id=$1 AND idempotency_key=$2',
        [command.tenantId, command.idempotencyKey]
      );
      if (prior.rows[0]) {
        const result = replayNativeConstruction(toConstructionRun(prior.rows[0]), command);
        await client.query('COMMIT');
        return result;
      }
      const built = await this.writeNativeBuild(client, command);
      const records = nativeConstructionRecords(built.draft, built, command);
      const { snapshot } = await this.writeSourceSnapshot(client, records.snapshot);
      const run = { ...records.run, sourceSnapshotId: snapshot.id };
      await this.writeConstructionRun(client, run);
      await this.writeConstructionInput(client, records.input);
      await this.writeCandidateSourceBinding(client, {
        tenantId: command.tenantId,
        agentId: command.agentId,
        runId: run.id,
        candidateId: built.candidate.id,
        sourceSnapshotId: snapshot.id,
        createdAt: command.now
      });
      await this.writeConstructionArtifactBinding(client, {
        tenantId: command.tenantId,
        agentId: command.agentId,
        runId: run.id,
        buildRequestDigest: built.artifact.buildRequestDigest,
        artifactRevisionId: built.artifact.id,
        artifactRevisionDigest: built.artifact.revisionDigest,
        createdAt: command.now
      });
      await this.writeConstructionStep(client, records.step);
      await client.query('COMMIT');
      return { run, replayed: false };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      // Other source kinds share the key's unique constraint. They may race
      // without this native-only lock; never overwrite their durable run.
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505' &&
        'constraint' in error &&
        error.constraint === 'agent_construction_runs_tenant_id_idempotency_key_key'
      )
        throw new AgentPlatformError(
          'construction_idempotency_conflict',
          'construction request conflicts with an existing record'
        );
      throw error;
    } finally {
      client.release();
    }
  }

  async insertCandidate(
    candidate: AgentCandidateRecord,
    expectedDraftVersion?: number
  ): Promise<void> {
    candidate = structuredClone(candidate);
    if (expectedDraftVersion === undefined) {
      if (candidate.sourceEvidence !== undefined)
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Candidate source requires a draft commit'
        );
      return this.writeCandidate(this.pool, candidate);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query<DraftRow>(
        'SELECT * FROM agent_drafts WHERE tenant_id=$1 AND agent_id=$2 FOR UPDATE',
        [candidate.tenantId, candidate.agentId]
      );
      const row = rows.rows[0];
      if (!row || Number(row.version) !== expectedDraftVersion)
        throw new AgentPlatformError('agent_version_conflict', 'Candidate source draft changed');
      validateCandidateSourceCommit(candidate, toDraft(row));
      await this.writeCandidate(client, candidate);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async writeCandidate(
    connection: Pool | PoolClient,
    candidate: AgentCandidateRecord
  ): Promise<void> {
    candidateWithValidatedSource(candidate);
    await connection.query(
      `INSERT INTO agent_candidates (id, tenant_id, agent_id, canonical_spec, behavior_digest,
         candidate_digest, compiler_version, required_suites, created_by, created_at${candidate.sourceEvidence ? ', source_evidence' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10${candidate.sourceEvidence ? ',$11::jsonb' : ''})`,
      [
        candidate.id,
        candidate.tenantId,
        candidate.agentId,
        JSON.stringify(candidate.canonicalSpec),
        candidate.behaviorDigest,
        candidate.candidateDigest,
        candidate.compilerVersion,
        JSON.stringify(candidate.requiredSuites),
        candidate.createdBy,
        candidate.createdAt,
        ...(candidate.sourceEvidence ? [JSON.stringify(candidate.sourceEvidence)] : [])
      ]
    );
  }

  async getCandidate(tenantId: string, id: string): Promise<AgentCandidateRecord | null> {
    const result = await this.pool.query<CandidateRow>(
      'SELECT * FROM agent_candidates WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toCandidate(row) : null;
  }

  async findCandidateByDigest(
    tenantId: string,
    agentId: string,
    candidateDigest: string
  ): Promise<AgentCandidateRecord | null> {
    const result = await this.pool.query<CandidateRow>(
      `SELECT * FROM agent_candidates
       WHERE tenant_id = $1 AND agent_id = $2 AND candidate_digest = $3`,
      [tenantId, agentId, candidateDigest]
    );
    const row = result.rows[0];
    return row ? toCandidate(row) : null;
  }

  async listCandidates(tenantId: string, agentId: string): Promise<AgentCandidateRecord[]> {
    const result = await this.pool.query<CandidateRow>(
      `SELECT * FROM agent_candidates WHERE tenant_id = $1 AND agent_id = $2
       ORDER BY created_at DESC`,
      [tenantId, agentId]
    );
    return result.rows.map(toCandidate);
  }

  async commitAdmissionDecision(
    input: AdmissionDecisionRecord,
    revisionId: string
  ): Promise<AdmissionCommit> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // All online decision writers lock the immutable candidate before
      // checking replay and ordering; the lock is shared across API instances.
      const candidates = await client.query<CandidateRow>(
        'SELECT * FROM agent_candidates WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [input.tenantId, input.candidateId]
      );
      const candidate = candidates.rows[0];
      if (!candidate)
        throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
      const prior = await client.query<DecisionRow>(
        'SELECT * FROM agent_admission_decisions WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY created_at ASC',
        [input.tenantId, input.candidateId]
      );
      const prepared = prepareAdmissionCommit(
        toCandidate(candidate),
        input,
        prior.rows.map(toDecision),
        revisionId
      );
      const { decision } = prepared;
      if (prepared.insertDecision) await this.writeDecision(client, decision);
      let revision = prepared.revision;
      if (revision) {
        const existing = await client.query<RevisionRow>(
          'SELECT * FROM agent_revisions WHERE tenant_id=$1 AND decision_id=$2',
          [input.tenantId, decision.id]
        );
        const row = existing.rows[0];
        if (row) revision = existingAdmissionRevision(revision, toRevision(row));
        else await this.writeRevision(client, revision);
      }
      await client.query('COMMIT');
      return { decision, revision };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async insertDecision(decision: AdmissionDecisionRecord): Promise<void> {
    await this.writeDecision(this.pool, decision);
  }

  private async writeDecision(
    connection: Pool | PoolClient,
    decision: AdmissionDecisionRecord
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_admission_decisions (id, tenant_id, agent_id, candidate_id,
         candidate_digest, evidence_set_digest, waiver_set_digest, policy_revision, outcome,
         reason_codes, decision_digest, attestation_key_id, attestation, supersedes_decision_id,
         created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        decision.id,
        decision.tenantId,
        decision.agentId,
        decision.candidateId,
        decision.candidateDigest,
        decision.evidenceSetDigest,
        decision.waiverSetDigest,
        decision.policyRevision,
        decision.outcome,
        JSON.stringify(decision.reasonCodes),
        decision.decisionDigest,
        decision.attestationKeyId,
        decision.attestation,
        decision.supersedesDecisionId,
        decision.createdBy,
        decision.createdAt
      ]
    );
  }

  async getDecision(tenantId: string, id: string): Promise<AdmissionDecisionRecord | null> {
    const result = await this.pool.query<DecisionRow>(
      'SELECT * FROM agent_admission_decisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toDecision(row) : null;
  }

  async listDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<AdmissionDecisionRecord[]> {
    const result = await this.pool.query<DecisionRow>(
      `SELECT * FROM agent_admission_decisions WHERE tenant_id = $1 AND candidate_id = $2
       ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return result.rows.map(toDecision);
  }

  async insertRelease(release: AgentReleaseRecord): Promise<AgentReleaseRecord | null> {
    const result = await this.pool.query<ReleaseRow>(
      `INSERT INTO agent_releases (id, tenant_id, agent_id, revision_id, revision_digest,
         channel, audience, release_notes, rollout_constraints, release_digest, created_by, created_at, i18n)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT (tenant_id, agent_id, revision_id, channel, audience) DO NOTHING
       RETURNING *`,
      [
        release.id,
        release.tenantId,
        release.agentId,
        release.revisionId,
        release.revisionDigest,
        release.channel,
        release.audience,
        JSON.stringify(release.releaseNotes),
        JSON.stringify(release.rolloutConstraints),
        release.releaseDigest,
        release.createdBy,
        release.createdAt,
        JSON.stringify(release.i18n ?? null)
      ]
    );
    const row = result.rows[0];
    return row ? toRelease(row) : null;
  }

  async getRelease(tenantId: string, id: string): Promise<AgentReleaseRecord | null> {
    const result = await this.pool.query<ReleaseRow>(
      'SELECT * FROM agent_releases WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toRelease(row) : null;
  }

  async listReleases(tenantId: string, agentId: string): Promise<AgentReleaseRecord[]> {
    const result = await this.pool.query<ReleaseRow>(
      `SELECT * FROM agent_releases WHERE tenant_id = $1 AND agent_id = $2
       ORDER BY created_at DESC`,
      [tenantId, agentId]
    );
    return result.rows.map(toRelease);
  }

  async insertRevocation(
    revocation: AgentReleaseRevocationRecord
  ): Promise<AgentReleaseRevocationRecord | null> {
    const result = await this.pool.query<RevocationRow>(
      `INSERT INTO agent_release_revocations (id, tenant_id, agent_id, release_id, reason_code,
         created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (release_id) DO NOTHING
       RETURNING *`,
      [
        revocation.id,
        revocation.tenantId,
        revocation.agentId,
        revocation.releaseId,
        revocation.reasonCode,
        revocation.createdBy,
        revocation.createdAt
      ]
    );
    const row = result.rows[0];
    return row ? toRevocation(row) : null;
  }

  async getRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<AgentReleaseRevocationRecord | null> {
    const result = await this.pool.query<RevocationRow>(
      'SELECT * FROM agent_release_revocations WHERE tenant_id = $1 AND release_id = $2',
      [tenantId, releaseId]
    );
    const row = result.rows[0];
    return row ? toRevocation(row) : null;
  }

  async saveInstallation(
    installation: AgentInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    if (expectedVersion === null) {
      await this.pool.query(
        `INSERT INTO agent_installations (id, tenant_id, agent_id, release_id, status, version,
           installed_by, created_at, updated_at, uninstalled_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          installation.id,
          installation.tenantId,
          installation.agentId,
          installation.releaseId,
          installation.status,
          installation.version,
          installation.installedBy,
          installation.createdAt,
          installation.updatedAt,
          installation.uninstalledAt
        ]
      );
      return;
    }
    const result = await this.pool.query(
      `UPDATE agent_installations SET release_id = $1, status = $2, version = $3,
         installed_by = $4, updated_at = $5, uninstalled_at = $6
       WHERE tenant_id = $7 AND agent_id = $8 AND version = $9`,
      [
        installation.releaseId,
        installation.status,
        installation.version,
        installation.installedBy,
        installation.updatedAt,
        installation.uninstalledAt,
        installation.tenantId,
        installation.agentId,
        expectedVersion
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getInstallation(installation.tenantId, installation.agentId);
      if (!current)
        throw new AgentPlatformError('agent_installation_not_found', 'installation not found');
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected installation version ${expectedVersion}, current is ${current.version}`
      );
    }
  }

  async getInstallation(
    tenantId: string,
    agentId: string
  ): Promise<AgentInstallationRecord | null> {
    const result = await this.pool.query<InstallationRow>(
      'SELECT * FROM agent_installations WHERE tenant_id = $1 AND agent_id = $2',
      [tenantId, agentId]
    );
    const row = result.rows[0];
    return row ? toInstallation(row) : null;
  }

  async getInstallationById(
    tenantId: string,
    installationId: string
  ): Promise<AgentInstallationRecord | null> {
    const result = await this.pool.query<InstallationRow>(
      'SELECT * FROM agent_installations WHERE tenant_id = $1 AND id = $2',
      [tenantId, installationId]
    );
    const row = result.rows[0];
    return row ? toInstallation(row) : null;
  }

  async listInstallations(tenantId: string): Promise<AgentInstallationRecord[]> {
    const result = await this.pool.query<InstallationRow>(
      'SELECT * FROM agent_installations WHERE tenant_id = $1 ORDER BY updated_at DESC',
      [tenantId]
    );
    return result.rows.map(toInstallation);
  }

  async saveAgent(agent: AgentRecord, expectedVersion: number): Promise<void> {
    const result = await this.pool.query(
      `UPDATE agents SET name = $1, bound_workflow_id = $2, avatar_ref = $3, a2a_disabled = $4,
         version = $5, updated_by = $6, updated_at = $7, i18n = $11::jsonb
       WHERE tenant_id = $8 AND id = $9 AND version = $10`,
      [
        JSON.stringify(agent.name),
        agent.boundWorkflowId,
        agent.avatarRef,
        agent.a2aDisabled,
        agent.version,
        agent.updatedBy,
        agent.updatedAt,
        agent.tenantId,
        agent.id,
        expectedVersion,
        JSON.stringify(agent.i18n ?? { defaultLocale: 'zh-CN', translations: {} })
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getAgent(agent.tenantId, agent.id);
      if (!current) throw new AgentPlatformError('agent_not_found', 'agent not found');
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected agent version ${expectedVersion}, current is ${current.version}`
      );
    }
  }

  async createWorkflow(
    workflow: WorkflowRecord,
    draft: WorkflowDraftRecord,
    editor: WorkflowEditorDocumentRecord
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO workflows (id, tenant_id, name, description, tags, version,
           idempotency_key, create_fingerprint, created_by, updated_by, created_at, updated_at, i18n)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [
          workflow.id,
          workflow.tenantId,
          JSON.stringify(workflow.name),
          JSON.stringify(workflow.description),
          JSON.stringify(workflow.tags),
          workflow.version,
          workflow.idempotencyKey,
          workflow.createFingerprint,
          workflow.createdBy,
          workflow.updatedBy,
          workflow.createdAt,
          workflow.updatedAt,
          JSON.stringify(workflow.i18n ?? { defaultLocale: 'zh-CN', translations: {} })
        ]
      );
      await client.query(
        `INSERT INTO workflow_drafts (id, tenant_id, workflow_id, spec, digest, version,
           created_by, updated_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          draft.id,
          draft.tenantId,
          draft.workflowId,
          JSON.stringify(draft.spec),
          draft.digest,
          draft.version,
          draft.createdBy,
          draft.updatedBy,
          draft.createdAt,
          draft.updatedAt
        ]
      );
      await client.query(
        `INSERT INTO workflow_editor_documents (id, tenant_id, workflow_id, draft_id, document,
           view_digest, view_version, created_by, updated_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          editor.id,
          editor.tenantId,
          editor.workflowId,
          editor.draftId,
          JSON.stringify(editor.document),
          editor.viewDigest,
          editor.viewVersion,
          editor.createdBy,
          editor.updatedBy,
          editor.createdAt,
          editor.updatedAt
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getWorkflow(tenantId: string, id: string): Promise<WorkflowRecord | null> {
    const result = await this.pool.query<WorkflowRow>(
      'SELECT * FROM workflows WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflow(row) : null;
  }

  async findWorkflowByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<WorkflowRecord | null> {
    const result = await this.pool.query<WorkflowRow>(
      'SELECT * FROM workflows WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, key]
    );
    const row = result.rows[0];
    return row ? toWorkflow(row) : null;
  }

  async listWorkflows(
    tenantId: string,
    options: WorkflowListOptions = {}
  ): Promise<WorkflowRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const result = await this.pool.query<WorkflowRow>(
      `SELECT * FROM workflows WHERE tenant_id = $1
       AND ($3::text IS NULL OR created_by = $3)
       AND ($4::text IS NULL OR id < $4)
       ORDER BY ${options.order === 'id' ? 'id DESC' : 'updated_at DESC, id DESC'} LIMIT $2`,
      [tenantId, limit, options.createdBy ?? null, options.beforeId ?? null]
    );
    return result.rows.map(toWorkflow);
  }

  async saveWorkflow(workflow: WorkflowRecord, expectedVersion: number): Promise<void> {
    const result = await this.pool.query(
      `UPDATE workflows SET name = $1, description = $2, tags = $3, version = $4,
         updated_by = $5, updated_at = $6, i18n = $10::jsonb
       WHERE tenant_id = $7 AND id = $8 AND version = $9`,
      [
        JSON.stringify(workflow.name),
        JSON.stringify(workflow.description),
        JSON.stringify(workflow.tags),
        workflow.version,
        workflow.updatedBy,
        workflow.updatedAt,
        workflow.tenantId,
        workflow.id,
        expectedVersion,
        JSON.stringify(workflow.i18n ?? { defaultLocale: 'zh-CN', translations: {} })
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getWorkflow(workflow.tenantId, workflow.id);
      if (!current) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected workflow version ${expectedVersion}, current is ${current.version}`
      );
    }
  }

  async getWorkflowDraft(
    tenantId: string,
    workflowId: string,
    options?: { client: PoolClient; lock: 'share' }
  ): Promise<WorkflowDraftRecord | null> {
    if (!options) await this.migrateDraftText('workflow', tenantId, workflowId);
    const result = await (options?.client ?? this.pool).query<WorkflowDraftRow>(
      `SELECT * FROM workflow_drafts WHERE tenant_id = $1 AND workflow_id = $2${options ? ' FOR SHARE' : ''}`,
      [tenantId, workflowId]
    );
    const row = result.rows[0];
    return row ? toWorkflowDraft(row) : null;
  }

  async saveWorkflowDraft(draft: WorkflowDraftRecord, expectedVersion: number): Promise<void> {
    const result = await this.pool.query(
      `UPDATE workflow_drafts SET spec = $1, digest = $2, version = $3,
         updated_by = $4, updated_at = $5
       WHERE tenant_id = $6 AND workflow_id = $7 AND version = $8`,
      [
        JSON.stringify(draft.spec),
        draft.digest,
        draft.version,
        draft.updatedBy,
        draft.updatedAt,
        draft.tenantId,
        draft.workflowId,
        expectedVersion
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getWorkflowDraft(draft.tenantId, draft.workflowId);
      if (!current)
        throw new AgentPlatformError('workflow_draft_not_found', 'workflow draft not found');
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected draft version ${expectedVersion}, current is ${current.version}`
      );
    }
  }

  async getWorkflowEditorDocument(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowEditorDocumentRecord | null> {
    const result = await this.pool.query<WorkflowEditorRow>(
      'SELECT * FROM workflow_editor_documents WHERE tenant_id = $1 AND workflow_id = $2',
      [tenantId, workflowId]
    );
    const row = result.rows[0];
    return row ? toWorkflowEditor(row) : null;
  }

  async saveWorkflowEditorDocument(
    document: WorkflowEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE workflow_editor_documents SET document = $1, view_digest = $2, view_version = $3,
         updated_by = $4, updated_at = $5
       WHERE tenant_id = $6 AND workflow_id = $7 AND view_version = $8`,
      [
        JSON.stringify(document.document),
        document.viewDigest,
        document.viewVersion,
        document.updatedBy,
        document.updatedAt,
        document.tenantId,
        document.workflowId,
        expectedViewVersion
      ]
    );
    if (result.rowCount === 0) {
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
  }

  async insertWorkflowRevision(revision: WorkflowRevisionRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_revisions (id, tenant_id, workflow_id, canonical_spec,
         behavior_digest, revision_digest, candidate_id, decision_id, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        revision.id,
        revision.tenantId,
        revision.workflowId,
        JSON.stringify(revision.canonicalSpec),
        revision.behaviorDigest,
        revision.revisionDigest,
        revision.candidateId,
        revision.decisionId,
        revision.createdBy,
        revision.createdAt
      ]
    );
  }

  async getWorkflowRevision(tenantId: string, id: string): Promise<WorkflowRevisionRecord | null> {
    const result = await this.pool.query<WorkflowRevisionRow>(
      'SELECT * FROM workflow_revisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowRevision(row) : null;
  }

  async listWorkflowRevisions(
    tenantId: string,
    workflowId: string,
    options: { limit?: number } = {}
  ): Promise<WorkflowRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const result = await this.pool.query<WorkflowRevisionRow>(
      `SELECT * FROM workflow_revisions WHERE tenant_id = $1 AND workflow_id = $2
       ORDER BY created_at DESC LIMIT $3`,
      [tenantId, workflowId, limit]
    );
    return result.rows.map(toWorkflowRevision);
  }

  // P12c batch 4: workflow production chain.

  async insertWorkflowSnapshot(snapshot: WorkflowAuthoringSnapshotRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_authoring_snapshots
         (id, tenant_id, workflow_id, purpose, behavior_digest, view_digest, canonical_spec,
          created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        snapshot.id,
        snapshot.tenantId,
        snapshot.workflowId,
        snapshot.purpose,
        snapshot.behaviorDigest,
        snapshot.viewDigest,
        snapshot.canonicalSpec !== undefined ? JSON.stringify(snapshot.canonicalSpec) : null,
        snapshot.createdBy,
        snapshot.createdAt
      ]
    );
  }

  async findWorkflowSnapshot(
    tenantId: string,
    workflowId: string,
    purpose: string,
    behaviorDigest: string,
    viewDigest: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    const result = await this.pool.query<WorkflowSnapshotRow>(
      `SELECT * FROM workflow_authoring_snapshots
       WHERE tenant_id = $1 AND workflow_id = $2 AND purpose = $3
         AND behavior_digest = $4 AND view_digest = $5`,
      [tenantId, workflowId, purpose, behaviorDigest, viewDigest]
    );
    const row = result.rows[0];
    return row ? toWorkflowSnapshot(row) : null;
  }

  async getWorkflowSnapshot(
    tenantId: string,
    id: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    const result = await this.pool.query<WorkflowSnapshotRow>(
      'SELECT * FROM workflow_authoring_snapshots WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowSnapshot(row) : null;
  }

  async insertWorkflowCandidate(candidate: WorkflowCandidateRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_candidates
         (id, tenant_id, workflow_id, snapshot_id, canonical_spec, behavior_digest,
          candidate_digest, compiler_version, schema_version, required_suites, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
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
        candidate.createdAt
      ]
    );
  }

  async findWorkflowCandidateByDigest(
    tenantId: string,
    workflowId: string,
    candidateDigest: string
  ): Promise<WorkflowCandidateRecord | null> {
    const result = await this.pool.query<WorkflowCandidateRow>(
      `SELECT * FROM workflow_candidates
       WHERE tenant_id = $1 AND workflow_id = $2 AND candidate_digest = $3`,
      [tenantId, workflowId, candidateDigest]
    );
    const row = result.rows[0];
    return row ? toWorkflowCandidate(row) : null;
  }

  async getWorkflowCandidate(
    tenantId: string,
    id: string
  ): Promise<WorkflowCandidateRecord | null> {
    const result = await this.pool.query<WorkflowCandidateRow>(
      'SELECT * FROM workflow_candidates WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowCandidate(row) : null;
  }

  async listWorkflowCandidates(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowCandidateRecord[]> {
    const result = await this.pool.query<WorkflowCandidateRow>(
      `SELECT * FROM workflow_candidates WHERE tenant_id = $1 AND workflow_id = $2
       ORDER BY created_at DESC`,
      [tenantId, workflowId]
    );
    return result.rows.map(toWorkflowCandidate);
  }

  async insertWorkflowEvidence(
    evidence: WorkflowValidationEvidenceRecord
  ): Promise<WorkflowValidationEvidenceRecord | null> {
    const result = await this.pool.query<WorkflowEvidenceRow>(
      `INSERT INTO workflow_validation_evidence
         (id, tenant_id, workflow_id, candidate_id, candidate_digest, suite, result,
          reason_codes, findings, evidence_digest, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (tenant_id, evidence_digest) DO NOTHING
       RETURNING *`,
      [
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
        evidence.createdAt
      ]
    );
    const row = result.rows[0];
    return row ? toWorkflowEvidence(row) : null;
  }

  async listWorkflowEvidence(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowValidationEvidenceRecord[]> {
    const result = await this.pool.query<WorkflowEvidenceRow>(
      `SELECT * FROM workflow_validation_evidence
       WHERE tenant_id = $1 AND candidate_id = $2 ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return result.rows.map(toWorkflowEvidence);
  }

  async insertWorkflowDecision(decision: WorkflowAdmissionDecisionRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_admission_decisions
         (id, tenant_id, workflow_id, candidate_id, candidate_digest, outcome, reason_codes,
          decision_digest, supersedes_decision_id, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        decision.id,
        decision.tenantId,
        decision.workflowId,
        decision.candidateId,
        decision.candidateDigest,
        decision.outcome,
        JSON.stringify(decision.reasonCodes),
        decision.decisionDigest,
        decision.supersedesDecisionId,
        decision.createdBy,
        decision.createdAt
      ]
    );
  }

  async getWorkflowDecision(
    tenantId: string,
    id: string
  ): Promise<WorkflowAdmissionDecisionRecord | null> {
    const result = await this.pool.query<WorkflowDecisionRow>(
      'SELECT * FROM workflow_admission_decisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowDecision(row) : null;
  }

  async listWorkflowDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowAdmissionDecisionRecord[]> {
    const result = await this.pool.query<WorkflowDecisionRow>(
      `SELECT * FROM workflow_admission_decisions
       WHERE tenant_id = $1 AND candidate_id = $2 ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return result.rows.map(toWorkflowDecision);
  }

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
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<WorkflowReleaseRow>(
        `INSERT INTO workflow_production_releases
         (id, tenant_id, workflow_id, revision_id, revision_digest, channel, release_notes,
          rollout_constraints, environment_id, execution_mode, provider_id, external_route_ref,
          release_digest, created_by, created_at, i18n)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)
       ON CONFLICT (tenant_id, workflow_id, revision_id, channel) DO NOTHING
       RETURNING *`,
        [
          release.id,
          release.tenantId,
          release.workflowId,
          release.revisionId,
          release.revisionDigest,
          release.channel,
          JSON.stringify(release.releaseNotes),
          JSON.stringify(release.rolloutConstraints),
          release.environmentId,
          release.executionMode,
          release.providerId,
          release.externalRouteRef,
          release.releaseDigest,
          release.createdBy,
          release.createdAt,
          JSON.stringify(release.i18n ?? null)
        ]
      );
      const row = result.rows[0];
      if (!row) {
        const existing = await client.query<WorkflowReleaseRow>(
          `SELECT * FROM workflow_production_releases
           WHERE tenant_id=$1 AND workflow_id=$2 AND revision_id=$3 AND channel=$4`,
          [release.tenantId, release.workflowId, release.revisionId, release.channel]
        );
        const prior = existing.rows[0];
        if (!prior) throw new AgentPlatformError('agent_invalid', 'release replay lookup failed');
        const pins = await client.query<WorkflowRuntimeRevisionRow>(
          'SELECT * FROM workflow_runtime_revisions WHERE tenant_id=$1 AND release_id=$2',
          [release.tenantId, prior.id]
        );
        const priorPins = pins.rows[0];
        if (!priorPins)
          throw new AgentPlatformError(
            'workflow_runtime_revision_not_found',
            'runtime revision missing for replayed release'
          );
        await client.query('COMMIT');
        return {
          release: toWorkflowRelease(prior),
          runtimeRevision: toWorkflowRuntimeRevision(priorPins),
          replayed: true
        };
      }
      await client.query(
        `INSERT INTO workflow_runtime_revisions
           (id, tenant_id, workflow_id, release_id, revision_id, revision_digest,
            deployment_revision_id, deployment_revision_digest, plan_digest,
            revision_digest_value, composition_revision_id, composition_revision_digest,
            plugin_resolution_digests, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          runtimeRevision.id,
          runtimeRevision.tenantId,
          runtimeRevision.workflowId,
          runtimeRevision.releaseId,
          runtimeRevision.revisionId,
          runtimeRevision.revisionDigest,
          runtimeRevision.deploymentRevisionId,
          runtimeRevision.deploymentRevisionDigest,
          runtimeRevision.planDigest,
          runtimeRevision.runtimeRevisionDigest,
          runtimeRevision.compositionRevisionId,
          runtimeRevision.compositionRevisionDigest,
          JSON.stringify(runtimeRevision.pluginResolutionDigests),
          runtimeRevision.createdAt
        ]
      );
      await client.query('COMMIT');
      return { release: toWorkflowRelease(row), runtimeRevision, replayed: false };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getWorkflowRelease(
    tenantId: string,
    id: string
  ): Promise<WorkflowProductionReleaseRecord | null> {
    const result = await this.pool.query<WorkflowReleaseRow>(
      'SELECT * FROM workflow_production_releases WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowRelease(row) : null;
  }

  async listWorkflowReleases(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowProductionReleaseRecord[]> {
    const result = await this.pool.query<WorkflowReleaseRow>(
      `SELECT * FROM workflow_production_releases
       WHERE tenant_id = $1 AND workflow_id = $2 ORDER BY created_at DESC`,
      [tenantId, workflowId]
    );
    return result.rows.map(toWorkflowRelease);
  }

  async insertWorkflowReleaseRevocation(
    revocation: WorkflowReleaseRevocationRecord
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const result = await this.pool.query<WorkflowRevocationRow>(
      `INSERT INTO workflow_release_revocations
         (id, tenant_id, workflow_id, release_id, reason_code, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (release_id) DO NOTHING
       RETURNING *`,
      [
        revocation.id,
        revocation.tenantId,
        revocation.workflowId,
        revocation.releaseId,
        revocation.reasonCode,
        revocation.createdBy,
        revocation.createdAt
      ]
    );
    const row = result.rows[0];
    return row ? toWorkflowRevocation(row) : null;
  }

  async getWorkflowReleaseRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const result = await this.pool.query<WorkflowRevocationRow>(
      'SELECT * FROM workflow_release_revocations WHERE tenant_id = $1 AND release_id = $2',
      [tenantId, releaseId]
    );
    const row = result.rows[0];
    return row ? toWorkflowRevocation(row) : null;
  }

  async getWorkflowRuntimeRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    const result = await this.pool.query<WorkflowRuntimeRevisionRow>(
      'SELECT * FROM workflow_runtime_revisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowRuntimeRevision(row) : null;
  }

  async getWorkflowRuntimeRevisionForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    const result = await this.pool.query<WorkflowRuntimeRevisionRow>(
      'SELECT * FROM workflow_runtime_revisions WHERE tenant_id = $1 AND release_id = $2',
      [tenantId, releaseId]
    );
    const row = result.rows[0];
    return row ? toWorkflowRuntimeRevision(row) : null;
  }

  // P12c batch 5: workflow debug compile records.

  async insertWorkflowDebugRevision(
    revision: WorkflowDebugRuntimeRevisionRecord
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const result = await this.pool.query<WorkflowDebugRevisionRow>(
      `INSERT INTO workflow_debug_runtime_revisions
         (id, tenant_id, workflow_id, snapshot_id, behavior_digest, revision_digest,
          plan_digest, triggers, environment_id, created_by, created_at, expires_at, candidate_id, plugin_resolution_digests)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (tenant_id, revision_digest) DO NOTHING
       RETURNING *`,
      [
        revision.id,
        revision.tenantId,
        revision.workflowId,
        revision.snapshotId,
        revision.behaviorDigest,
        revision.revisionDigest,
        revision.planDigest,
        JSON.stringify(revision.triggers),
        revision.environmentId,
        revision.createdBy,
        revision.createdAt,
        revision.expiresAt,
        revision.candidateId ?? null,
        JSON.stringify(revision.pluginResolutionDigests ?? [])
      ]
    );
    const row = result.rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  async getWorkflowDebugRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const result = await this.pool.query<WorkflowDebugRevisionRow>(
      'SELECT * FROM workflow_debug_runtime_revisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  async findWorkflowDebugRevisionByDigest(
    tenantId: string,
    revisionDigest: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const result = await this.pool.query<WorkflowDebugRevisionRow>(
      'SELECT * FROM workflow_debug_runtime_revisions WHERE tenant_id = $1 AND revision_digest = $2',
      [tenantId, revisionDigest]
    );
    const row = result.rows[0];
    return row ? toWorkflowDebugRevision(row) : null;
  }

  // P19 batch 26: agent authoring snapshots. The legacy agent debug compile
  // plane (agent_debug_runtime_revisions) was retired in the 2026-10 cycle;
  // historical rows are preserved with no remaining writer.

  async insertAgentSnapshot(snapshot: AgentAuthoringSnapshotRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_authoring_snapshots
         (id, tenant_id, agent_id, purpose, behavior_digest, authority_digest,
          workflow_bindings, capability_resolutions, view_digest, canonical_spec,
          created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        snapshot.id,
        snapshot.tenantId,
        snapshot.agentId,
        snapshot.purpose,
        snapshot.behaviorDigest,
        snapshot.authorityDigest,
        JSON.stringify(snapshot.workflowBindings),
        JSON.stringify(snapshot.capabilityResolutions.map(encodeAgentDebugPluginSeal)),
        snapshot.viewDigest,
        snapshot.canonicalSpec !== undefined ? JSON.stringify(snapshot.canonicalSpec) : null,
        snapshot.createdBy,
        snapshot.createdAt
      ]
    );
  }

  async getAgentSnapshot(
    tenantId: string,
    id: string
  ): Promise<AgentAuthoringSnapshotRecord | null> {
    const result = await this.pool.query<AgentSnapshotRow>(
      'SELECT * FROM agent_authoring_snapshots WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toAgentSnapshot(row) : null;
  }

  async purgeExpiredDebugSnapshots(input: {
    tenantId: string;
    now: Date;
    admissionWindowMs: number;
    isReferenced: (snapshotId: string) => Promise<boolean>;
    limit?: number;
  }): Promise<number> {
    const cutoff = input.now.getTime() - input.admissionWindowMs;
    // Age-only candidate scan, bounded: the retention predicate decides
    // per-snapshot, so an audit/recovery/in-flight reference always survives.
    const result = await this.pool.query<AgentSnapshotRow>(
      `SELECT * FROM agent_authoring_snapshots
       WHERE tenant_id = $1 AND purpose = 'debug' AND created_at < $2
       ORDER BY created_at LIMIT $3`,
      [input.tenantId, new Date(cutoff), Math.max(1, input.limit ?? 100)]
    );
    let purged = 0;
    for (const row of result.rows) {
      if (await input.isReferenced(row.id)) continue;
      await this.pool.query(
        'DELETE FROM agent_authoring_snapshots WHERE tenant_id = $1 AND id = $2',
        [input.tenantId, row.id]
      );
      purged += 1;
    }
    return purged;
  }

  // P12c batch 6 (b-1): construction build plane.

  async insertConstructionRun(run: ConstructionRun): Promise<void> {
    return this.writeConstructionRun(this.pool, run);
  }

  private async writeConstructionRun(
    connection: Pool | PoolClient,
    run: ConstructionRun
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_construction_runs (id, tenant_id, agent_id, status, candidate_id,
         attempt_count, next_attempt_at, fence_token, last_error_code, source_snapshot_id,
         idempotency_key, idempotency_fingerprint, version, created_by, updated_by,
         created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        run.id,
        run.tenantId,
        run.agentId,
        run.status,
        run.candidateId,
        run.attemptCount,
        run.nextAttemptAt,
        run.fenceToken,
        run.lastErrorCode,
        run.sourceSnapshotId,
        run.idempotencyKey,
        run.idempotencyFingerprint,
        run.version,
        run.createdBy,
        run.updatedBy,
        run.createdAt,
        run.updatedAt
      ]
    );
  }

  async getConstructionRun(tenantId: string, id: string): Promise<ConstructionRun | null> {
    const result = await this.pool.query<ConstructionRunRow>(
      'SELECT * FROM agent_construction_runs WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toConstructionRun(row) : null;
  }

  async findConstructionRunByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<ConstructionRun | null> {
    const result = await this.pool.query<ConstructionRunRow>(
      'SELECT * FROM agent_construction_runs WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, key]
    );
    const row = result.rows[0];
    return row ? toConstructionRun(row) : null;
  }

  async listConstructionRuns(
    tenantId: string,
    agentId: string,
    options: { sourceKind?: SourceKind; limit?: number } = {}
  ): Promise<ConstructionRunSummary[]> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const params: unknown[] = [tenantId, agentId];
    let filter = '';
    if (options.sourceKind !== undefined) {
      params.push(options.sourceKind);
      filter = `AND i.source_kind = $${params.length}`;
    }
    params.push(limit);
    const result = await this.pool.query<ConstructionRunRow & { source_kind: SourceKind }>(
      `SELECT r.*, i.source_kind
       FROM agent_construction_runs r
       LEFT JOIN agent_construction_inputs i ON i.run_id = r.id
       WHERE r.tenant_id = $1 AND r.agent_id = $2 ${filter}
       ORDER BY r.created_at DESC LIMIT $${params.length}`,
      params
    );
    return result.rows.map((row) => ({
      run: toConstructionRun(row),
      sourceKind: row.source_kind ?? ('native' as SourceKind)
    }));
  }

  async beginConstructionRun(tenantId: string, runId: string, now: Date): Promise<ConstructionRun> {
    const result = await this.pool.query<ConstructionRunRow>(
      `UPDATE agent_construction_runs
       SET attempt_count = attempt_count + 1, fence_token = fence_token + 1,
           version = version + 1, updated_at = $3
       WHERE tenant_id = $1 AND id = $2
         AND status NOT IN ('succeeded', 'needs_resolution', 'blocked', 'cancelled', 'failed_permanent')
       RETURNING *`,
      [tenantId, runId, now]
    );
    const row = result.rows[0];
    if (row) return toConstructionRun(row);
    const existing = await this.getConstructionRun(tenantId, runId);
    if (!existing)
      throw new AgentPlatformError('construction_not_found', 'construction run not found');
    throw new AgentPlatformError(
      'construction_execution_conflict',
      'construction status cannot be executed'
    );
  }

  async advanceConstructionRun(command: AdvanceConstructionCommand): Promise<ConstructionRun> {
    if (!validConstructionTransition(command.fromStatus, command.toStatus)) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction transition is invalid'
      );
    }
    const result = await this.pool.query<ConstructionRunRow>(
      `UPDATE agent_construction_runs
       SET status = $4, candidate_id = COALESCE($5, candidate_id),
           version = version + 1, updated_at = $6
       WHERE tenant_id = $1 AND id = $2 AND fence_token = $3 AND status = $7
       RETURNING *`,
      [
        command.tenantId,
        command.runId,
        command.fenceToken,
        command.toStatus,
        command.candidateId ?? null,
        command.now,
        command.fromStatus
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction advance precondition failed'
      );
    }
    return toConstructionRun(row);
  }

  async completeConstructionRun(command: CompleteConstructionCommand): Promise<ConstructionRun> {
    if (!isTerminalConstructionStatus(command.status)) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction completion status is not terminal'
      );
    }
    const result = await this.pool.query<ConstructionRunRow>(
      `UPDATE agent_construction_runs
       SET status = $4, last_error_code = COALESCE($5, last_error_code),
           candidate_id = COALESCE($6, candidate_id),
           source_snapshot_id = COALESCE($7, source_snapshot_id),
           version = version + 1, updated_at = $8
       WHERE tenant_id = $1 AND id = $2 AND fence_token = $3
       RETURNING *`,
      [
        command.tenantId,
        command.runId,
        command.fenceToken,
        command.status,
        command.errorCode ?? null,
        command.candidateId ?? null,
        command.sourceSnapshotId ?? null,
        command.now
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction completion precondition failed'
      );
    }
    return toConstructionRun(row);
  }

  async releaseConstructionForRetry(command: RetryConstructionCommand): Promise<ConstructionRun> {
    const result = await this.pool.query<ConstructionRunRow>(
      `UPDATE agent_construction_runs
       SET next_attempt_at = $4, last_error_code = $5, version = version + 1, updated_at = $6
       WHERE tenant_id = $1 AND id = $2 AND fence_token = $3
       RETURNING *`,
      [
        command.tenantId,
        command.runId,
        command.fenceToken,
        new Date(command.now.getTime() + command.retryDelayMs),
        command.errorCode,
        command.now
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction retry release precondition failed'
      );
    }
    return toConstructionRun(row);
  }

  async insertConstructionInput(input: ConstructionInput): Promise<void> {
    return this.writeConstructionInput(this.pool, input);
  }

  private async writeConstructionInput(
    connection: Pool | PoolClient,
    input: ConstructionInput
  ): Promise<void> {
    const payload = marshalConstructionSource(input.source);
    const digest = `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
    if (digest !== input.sourceDigest) {
      throw new AgentPlatformError(
        'construction_invalid',
        'construction input payload digest mismatch'
      );
    }
    await connection.query(
      `INSERT INTO agent_construction_inputs (id, tenant_id, run_id, agent_id,
         base_draft_version, source_kind, source_version, source_payload, source_digest,
         created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        input.id,
        input.tenantId,
        input.runId,
        input.agentId,
        input.baseDraftVersion,
        input.source.kind,
        input.source.version,
        payload,
        input.sourceDigest,
        input.createdBy,
        input.createdAt
      ]
    );
  }

  async getConstructionInput(tenantId: string, runId: string): Promise<ConstructionInput | null> {
    const result = await this.pool.query<ConstructionInputRow>(
      'SELECT * FROM agent_construction_inputs WHERE tenant_id = $1 AND run_id = $2',
      [tenantId, runId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return toConstructionInput(row);
  }

  async persistConstructionConversion(
    persistence: ConstructionConversionPersistence
  ): Promise<void> {
    const { output, resolutionItems } = persistence;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agent_construction_outputs (id, tenant_id, run_id, agent_id,
           source_snapshot_id, adapter_kind, adapter_version, draft_spec, canonical_digest,
           report, report_digest, outcome, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          output.id,
          output.tenantId,
          output.runId,
          output.agentId,
          output.sourceSnapshotId,
          output.adapterKind,
          output.adapterVersion,
          JSON.stringify(output.draftSpec),
          output.canonicalDigest,
          JSON.stringify(output.report),
          output.reportDigest,
          output.outcome,
          output.createdBy,
          output.createdAt
        ]
      );
      for (const item of resolutionItems) {
        await client.query(
          `INSERT INTO agent_construction_resolution_items (id, tenant_id, run_id, code,
             path, source_element_id, message, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            item.id,
            item.tenantId,
            item.runId,
            item.code,
            item.path,
            item.sourceElementId,
            item.message,
            item.createdAt
          ]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getConstructionConversion(
    tenantId: string,
    runId: string
  ): Promise<ConstructionConversionPersistence | null> {
    const outputResult = await this.pool.query<ConstructionOutputRow>(
      'SELECT * FROM agent_construction_outputs WHERE tenant_id = $1 AND run_id = $2',
      [tenantId, runId]
    );
    const outputRow = outputResult.rows[0];
    if (!outputRow) return null;
    const itemResult = await this.pool.query<ResolutionItemRow>(
      `SELECT * FROM agent_construction_resolution_items
       WHERE tenant_id = $1 AND run_id = $2
       ORDER BY code, path, source_element_id, message`,
      [tenantId, runId]
    );
    return {
      output: toConstructionOutput(outputRow),
      resolutionItems: itemResult.rows.map(toResolutionItem)
    };
  }

  async appendConstructionStep(step: ConstructionStepEvidence): Promise<void> {
    return this.writeConstructionStep(this.pool, step);
  }

  private async writeConstructionStep(
    connection: Pool | PoolClient,
    step: ConstructionStepEvidence
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_construction_step_evidence (id, tenant_id, run_id, stage, outcome,
         attempt, fence_token, input_digest, output_digest, reason_codes, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        step.id,
        step.tenantId,
        step.runId,
        step.stage,
        step.outcome,
        step.attempt,
        step.fenceToken,
        step.inputDigest,
        step.outputDigest,
        JSON.stringify(step.reasonCodes),
        step.occurredAt
      ]
    );
  }

  async listConstructionSteps(
    tenantId: string,
    runId: string
  ): Promise<ConstructionStepEvidence[]> {
    const result = await this.pool.query<ConstructionStepRow>(
      `SELECT * FROM agent_construction_step_evidence
       WHERE tenant_id = $1 AND run_id = $2 ORDER BY occurred_at, id`,
      [tenantId, runId]
    );
    return result.rows.map(toConstructionStep);
  }

  async createOrGetSourceSnapshot(
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }> {
    return this.writeSourceSnapshot(this.pool, snapshot);
  }

  private async writeSourceSnapshot(
    connection: Pool | PoolClient,
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }> {
    const inserted = await connection.query<SourceSnapshotRow>(
      `INSERT INTO agent_source_snapshots (id, tenant_id, agent_id, source_kind, source_version,
         provenance_digest, content_digest, diagnostic_codes, retrieved_at, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (tenant_id, agent_id, provenance_digest, content_digest) DO NOTHING
       RETURNING *`,
      [
        snapshot.id,
        snapshot.tenantId,
        snapshot.agentId,
        snapshot.sourceKind,
        snapshot.sourceVersion,
        snapshot.provenanceDigest,
        snapshot.contentDigest,
        JSON.stringify(snapshot.diagnosticCodes),
        snapshot.retrievedAt,
        snapshot.createdBy,
        snapshot.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { snapshot: toSourceSnapshot(insertedRow), created: true };
    const existing = await connection.query<SourceSnapshotRow>(
      `SELECT * FROM agent_source_snapshots
       WHERE tenant_id = $1 AND agent_id = $2 AND provenance_digest = $3 AND content_digest = $4`,
      [snapshot.tenantId, snapshot.agentId, snapshot.provenanceDigest, snapshot.contentDigest]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AgentPlatformError('construction_invalid', 'source snapshot replay lookup failed');
    }
    return { snapshot: toSourceSnapshot(row), created: false };
  }

  async insertCandidateSourceBinding(binding: CandidateSourceBinding): Promise<void> {
    return this.writeCandidateSourceBinding(this.pool, binding);
  }

  private async writeCandidateSourceBinding(
    connection: Pool | PoolClient,
    binding: CandidateSourceBinding
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_candidate_sources (tenant_id, run_id, agent_id, candidate_id,
         source_snapshot_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        binding.tenantId,
        binding.runId,
        binding.agentId,
        binding.candidateId,
        binding.sourceSnapshotId,
        binding.createdAt
      ]
    );
  }

  async getCandidateSourceBindingByRun(
    tenantId: string,
    runId: string
  ): Promise<CandidateSourceBinding | null> {
    const result = await this.pool.query<CandidateSourceRow>(
      'SELECT * FROM agent_candidate_sources WHERE tenant_id = $1 AND run_id = $2',
      [tenantId, runId]
    );
    const row = result.rows[0];
    return row
      ? {
          tenantId: row.tenant_id,
          runId: row.run_id,
          agentId: row.agent_id,
          candidateId: row.candidate_id,
          sourceSnapshotId: row.source_snapshot_id,
          createdAt: row.created_at
        }
      : null;
  }

  async createOrGetArtifactRevision(
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }> {
    return this.writeArtifactRevision(this.pool, revision);
  }

  private async writeArtifactRevision(
    connection: Pool | PoolClient,
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }> {
    const inserted = await connection.query<ArtifactRevisionRow>(
      `INSERT INTO agent_artifact_revisions (id, tenant_id, agent_id, source_kind, source_revision,
         source_digest, build_request_digest, build_plan_digest, artifact_reference, artifact_digest,
         runtime_manifest, manifest_digest, evidence, inspection_checks, policy_revision,
         environment_fingerprint, builder_identity, revision_digest, created_by, created_at, native_bundle)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       ON CONFLICT (tenant_id, revision_digest) DO NOTHING
       RETURNING *`,
      [
        revision.id,
        revision.tenantId,
        revision.agentId,
        revision.sourceKind,
        revision.sourceRevision,
        revision.sourceDigest,
        revision.buildRequestDigest,
        revision.buildPlanDigest,
        revision.artifactReference,
        revision.artifactDigest,
        revision.runtimeManifest,
        revision.manifestDigest,
        JSON.stringify(revision.evidence),
        JSON.stringify(revision.inspectionChecks),
        revision.policyRevision,
        revision.environmentFingerprint,
        revision.builderIdentity,
        revision.revisionDigest,
        revision.createdBy,
        revision.createdAt,
        revision.nativeBundle ?? null
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { revision: toArtifactRevision(insertedRow), created: true };
    const existing = await connection.query<ArtifactRevisionRow>(
      'SELECT * FROM agent_artifact_revisions WHERE tenant_id = $1 AND revision_digest = $2',
      [revision.tenantId, revision.revisionDigest]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AgentPlatformError(
        'construction_invalid',
        'artifact revision replay lookup failed'
      );
    }
    return { revision: toArtifactRevision(row), created: false };
  }

  async insertConstructionArtifactBinding(binding: ConstructionArtifactBinding): Promise<void> {
    return this.writeConstructionArtifactBinding(this.pool, binding);
  }

  private async writeConstructionArtifactBinding(
    connection: Pool | PoolClient,
    binding: ConstructionArtifactBinding
  ): Promise<void> {
    await connection.query(
      `INSERT INTO agent_construction_artifacts (tenant_id, run_id, agent_id,
         build_request_digest, artifact_revision_id, artifact_revision_digest, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        binding.tenantId,
        binding.runId,
        binding.agentId,
        binding.buildRequestDigest,
        binding.artifactRevisionId,
        binding.artifactRevisionDigest,
        binding.createdAt
      ]
    );
  }

  async getArtifactRevisionForConstruction(
    tenantId: string,
    runId: string
  ): Promise<ArtifactRevision | null> {
    const result = await this.pool.query<ArtifactRevisionRow>(
      `SELECT ar.* FROM agent_construction_artifacts ca
       JOIN agent_artifact_revisions ar ON ar.id = ca.artifact_revision_id
       WHERE ca.tenant_id = $1 AND ca.run_id = $2`,
      [tenantId, runId]
    );
    const row = result.rows[0];
    return row ? toArtifactRevision(row) : null;
  }

  async insertCandidateArtifactBinding(binding: CandidateArtifactBinding): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_candidate_artifacts (tenant_id, candidate_id, agent_id,
         artifact_revision_id, artifact_revision_digest, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        binding.tenantId,
        binding.candidateId,
        binding.agentId,
        binding.artifactRevisionId,
        binding.artifactRevisionDigest,
        binding.createdAt
      ]
    );
  }

  // P12c batch 6 (b-4b): plugin resolution plane. Snapshot payloads round-trip
  // through the domain decode functions, which re-derive and re-check the
  // persisted digest on every read (legacy closed-decoder behavior).
  async createOrGetPluginDefinition(
    definition: PluginDefinitionRecord
  ): Promise<{ definition: PluginDefinitionRecord; created: boolean }> {
    const inserted = await this.pool.query<PluginDefinitionRow>(
      `INSERT INTO plugin_definitions
         (id, key, interface_schema_digest, operations, revision_digest, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (revision_digest) DO NOTHING
       RETURNING *`,
      [
        definition.id,
        definition.key,
        definition.interfaceSchemaDigest,
        JSON.stringify(definition.operations),
        definition.revisionDigest,
        definition.createdBy,
        definition.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { definition: toPluginDefinition(insertedRow), created: true };
    const existing = await this.getPluginDefinitionByDigest(definition.revisionDigest);
    if (!existing)
      throw new AgentPlatformError('plugin_invalid', 'plugin definition replay lookup failed');
    return { definition: existing, created: false };
  }

  async getPluginDefinitionByDigest(digest: string): Promise<PluginDefinitionRecord | null> {
    const result = await this.pool.query<PluginDefinitionRow>(
      'SELECT * FROM plugin_definitions WHERE revision_digest = $1',
      [digest]
    );
    const row = result.rows[0];
    return row ? toPluginDefinition(row) : null;
  }

  async createOrGetPluginProviderRevision(
    provider: PluginProviderRevisionRecord
  ): Promise<{ provider: PluginProviderRevisionRecord; created: boolean }> {
    const inserted = await this.pool.query<PluginProviderRow>(
      `INSERT INTO plugin_provider_revisions
         (tenant_id, id, plugin_definition_id, source_id, source_revision_id,
          source_revision_digest, provider_kind, provider_protocol, snapshot, revision_digest,
          created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (tenant_id, revision_digest) DO NOTHING
       RETURNING *`,
      [
        provider.tenantId,
        provider.id,
        provider.pluginDefinitionId,
        provider.sourceId,
        provider.sourceRevisionId,
        provider.sourceRevisionDigest,
        provider.kind,
        provider.protocol,
        JSON.stringify(encodePluginProviderRevisionSnapshot(provider)),
        provider.revisionDigest,
        provider.createdBy,
        provider.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { provider: toPluginProviderRevision(insertedRow), created: true };
    const existing = await this.pool.query<PluginProviderRow>(
      `SELECT * FROM plugin_provider_revisions
       WHERE tenant_id = $1 AND revision_digest = $2`,
      [provider.tenantId, provider.revisionDigest]
    );
    const row = existing.rows[0];
    if (!row)
      throw new AgentPlatformError('plugin_invalid', 'plugin provider replay lookup failed');
    return { provider: toPluginProviderRevision(row), created: false };
  }

  async getPluginProviderRevision(
    tenantId: string,
    id: string
  ): Promise<PluginProviderRevisionRecord | null> {
    const result = await this.pool.query<PluginProviderRow>(
      'SELECT * FROM plugin_provider_revisions WHERE tenant_id = $1 AND id = $2',
      [tenantId, id]
    );
    const row = result.rows[0];
    return row ? toPluginProviderRevision(row) : null;
  }

  async createOrGetPluginResolution(
    resolution: PluginResolutionRecord
  ): Promise<{ resolution: PluginResolutionRecord; created: boolean }> {
    const inserted = await this.pool.query<PluginResolutionRow>(
      `INSERT INTO plugin_resolutions
         (tenant_id, id, agent_id, candidate_id, binding_id, provider_revision_id,
          snapshot, resolution_digest, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_id, candidate_id, binding_id) DO NOTHING
       RETURNING *`,
      [
        resolution.tenantId,
        resolution.id,
        resolution.agentId,
        resolution.candidateId,
        resolution.bindingId,
        resolution.providerRevisionId,
        JSON.stringify(encodePluginResolutionSnapshot(resolution)),
        resolution.resolutionDigest,
        resolution.createdBy,
        resolution.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { resolution: toPluginResolution(insertedRow), created: true };
    const existing = await this.pool.query<PluginResolutionRow>(
      `SELECT * FROM plugin_resolutions
       WHERE tenant_id = $1 AND candidate_id = $2 AND binding_id = $3`,
      [resolution.tenantId, resolution.candidateId, resolution.bindingId]
    );
    const row = existing.rows[0];
    if (!row)
      throw new AgentPlatformError('plugin_invalid', 'plugin resolution replay lookup failed');
    return { resolution: toPluginResolution(row), created: false };
  }

  async createOrGetPluginResolutionsBatch(
    resolutions: readonly PluginResolutionRecord[]
  ): Promise<PluginResolutionRecord[]> {
    if (resolutions.length === 0) return [];
    const { tenantId, candidateId } = resolutions[0]!;
    const requested = new Map<string, PluginResolutionRecord>();
    const ids = new Set<string>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== tenantId ||
        resolution.candidateId !== candidateId ||
        requested.has(resolution.bindingId) ||
        ids.has(resolution.id)
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Candidate plugin resolution set is inconsistent.'
        );
      requested.set(resolution.bindingId, resolution);
      ids.add(resolution.id);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify(['candidate-plugin-resolutions', tenantId, candidateId])
      ]);
      const existing = await client.query<PluginResolutionRow>(
        `SELECT * FROM plugin_resolutions
         WHERE tenant_id=$1 AND candidate_id=$2 FOR UPDATE`,
        [tenantId, candidateId]
      );
      let stored: PluginResolutionRecord[];
      if (existing.rows.length > 0) {
        stored = existing.rows.map(toPluginResolution);
        if (
          stored.length !== requested.size ||
          stored.some(
            (resolution) =>
              requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
          )
        )
          throw new AgentPlatformError(
            'plugin_resolution_binding_conflict',
            'Candidate plugin resolution set conflicts with stored content.'
          );
      } else {
        stored = [];
        for (const resolution of resolutions) {
          const inserted = await client.query<PluginResolutionRow>(
            `INSERT INTO plugin_resolutions
               (tenant_id, id, agent_id, candidate_id, binding_id, provider_revision_id,
                snapshot, resolution_digest, created_by, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING *`,
            [
              resolution.tenantId,
              resolution.id,
              resolution.agentId,
              resolution.candidateId,
              resolution.bindingId,
              resolution.providerRevisionId,
              JSON.stringify(encodePluginResolutionSnapshot(resolution)),
              resolution.resolutionDigest,
              resolution.createdBy,
              resolution.createdAt
            ]
          );
          stored.push(toPluginResolution(inserted.rows[0]!));
        }
      }
      stored.sort((a, b) => a.bindingId.localeCompare(b.bindingId));
      await client.query('COMMIT');
      return stored;
    } catch (cause) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([cause, rollbackError], 'Plugin resolution rollback failed', {
          cause: rollbackError
        });
      }
      throw cause;
    } finally {
      client.release();
    }
  }

  async listPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<PluginResolutionRecord[]> {
    const result = await this.pool.query<PluginResolutionRow>(
      `SELECT * FROM plugin_resolutions
       WHERE tenant_id = $1 AND candidate_id = $2
       ORDER BY binding_id, provider_revision_id, id`,
      [tenantId, candidateId]
    );
    return result.rows.map(toPluginResolution);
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
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify(['workflow-candidate-plugin-resolutions', tenantId, candidateId])
      ]);
      const candidate = await client.query<{ candidate_digest: string }>(
        `SELECT candidate_digest FROM workflow_candidates
         WHERE tenant_id=$1 AND workflow_id=$2 AND id=$3 FOR SHARE`,
        [tenantId, workflowId, candidateId]
      );
      if (candidate.rows[0]?.candidate_digest !== candidateDigest)
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Workflow plugin resolution candidate identity is invalid.'
        );
      const existing = await client.query<WorkflowPluginResolutionRow>(
        `SELECT * FROM workflow_plugin_resolutions
         WHERE tenant_id=$1 AND candidate_id=$2 FOR UPDATE`,
        [tenantId, candidateId]
      );
      let stored: WorkflowPluginResolutionRecord[];
      if (existing.rows.length > 0) {
        stored = existing.rows.map(toWorkflowPluginResolution);
        if (
          stored.length !== requested.size ||
          stored.some(
            (resolution) =>
              requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
          )
        )
          throw new AgentPlatformError(
            'plugin_resolution_binding_conflict',
            'Workflow candidate plugin resolution set conflicts with stored content.'
          );
      } else {
        stored = [];
        for (const resolution of resolutions) {
          const inserted = await client.query<WorkflowPluginResolutionRow>(
            `INSERT INTO workflow_plugin_resolutions
               (tenant_id, id, workflow_id, candidate_id, binding_id, provider_revision_id,
                snapshot, resolution_digest, created_by, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING *`,
            [
              resolution.tenantId,
              resolution.id,
              resolution.workflowId,
              resolution.candidateId,
              resolution.bindingId,
              resolution.providerRevisionId,
              JSON.stringify(encodeWorkflowPluginResolutionSnapshot(resolution)),
              resolution.resolutionDigest,
              resolution.createdBy,
              resolution.createdAt
            ]
          );
          stored.push(toWorkflowPluginResolution(inserted.rows[0]!));
        }
      }
      stored.sort((a, b) => a.bindingId.localeCompare(b.bindingId));
      await client.query('COMMIT');
      return stored;
    } catch (cause) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError(
          [cause, rollbackError],
          'Workflow plugin resolution rollback failed',
          { cause: rollbackError }
        );
      }
      throw cause;
    } finally {
      client.release();
    }
  }

  async listWorkflowPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowPluginResolutionRecord[]> {
    const result = await this.pool.query<WorkflowPluginResolutionRow>(
      `SELECT * FROM workflow_plugin_resolutions
       WHERE tenant_id=$1 AND candidate_id=$2
       ORDER BY binding_id, provider_revision_id, id`,
      [tenantId, candidateId]
    );
    return result.rows.map(toWorkflowPluginResolution);
  }

  // P12c batch 6 (b-4c): candidate configuration resolutions.
  async createOrGetCandidateConfigurationResolution(
    resolution: CandidateConfigurationResolutionRecord
  ): Promise<{ resolution: CandidateConfigurationResolutionRecord; created: boolean }> {
    const inserted = await this.pool.query<CandidateConfigurationRow>(
      `INSERT INTO agent_candidate_configuration_resolutions
         (tenant_id, id, agent_id, candidate_id, candidate_digest, artifact_revision_id,
          artifact_revision_digest, closure_digest, snapshot, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (tenant_id, candidate_id) DO NOTHING
       RETURNING *`,
      [
        resolution.tenantId,
        resolution.id,
        resolution.agentId,
        resolution.candidateId,
        resolution.candidateDigest,
        resolution.artifactRevisionId,
        resolution.artifactRevisionDigest,
        resolution.closureDigest,
        JSON.stringify(encodeCandidateConfigurationSnapshot(resolution)),
        resolution.createdBy,
        resolution.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow)
      return { resolution: toCandidateConfigurationResolution(insertedRow), created: true };
    const existing = await this.getCandidateConfigurationResolution(
      resolution.tenantId,
      resolution.candidateId
    );
    if (!existing)
      throw new AgentPlatformError(
        'candidate_configuration_invalid',
        'candidate configuration replay lookup failed'
      );
    return { resolution: existing, created: false };
  }

  async getCandidateConfigurationResolution(
    tenantId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord | null> {
    const result = await this.pool.query<CandidateConfigurationRow>(
      `SELECT * FROM agent_candidate_configuration_resolutions
       WHERE tenant_id = $1 AND candidate_id = $2`,
      [tenantId, candidateId]
    );
    const row = result.rows[0];
    return row ? toCandidateConfigurationResolution(row) : null;
  }

  async getCandidateArtifactRevision(
    tenantId: string,
    candidateId: string
  ): Promise<ArtifactRevision | null> {
    const result = await this.pool.query<ArtifactRevisionRow>(
      `SELECT revision.* FROM agent_artifact_revisions revision
       JOIN agent_candidate_artifacts binding
         ON binding.tenant_id = revision.tenant_id
        AND binding.artifact_revision_id = revision.id
       WHERE binding.tenant_id = $1 AND binding.candidate_id = $2`,
      [tenantId, candidateId]
    );
    const row = result.rows[0];
    return row ? toArtifactRevision(row) : null;
  }

  // P12c batch 6 (b-4d): validation evidence plane.
  async createOrGetEvidence(
    evidence: ValidationEvidenceRecord
  ): Promise<{ evidence: ValidationEvidenceRecord; created: boolean }> {
    const inserted = await this.pool.query<EvidenceRow>(
      `INSERT INTO agent_evidence
         (tenant_id, id, agent_id, candidate_id, candidate_digest, suite, executor,
          environment_fingerprint, policy_revision, result, payload_digest, evidence_digest,
          reason_codes, findings, expires_at, snapshot, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (tenant_id, candidate_id, evidence_digest) DO NOTHING
       RETURNING *`,
      [
        evidence.tenantId,
        evidence.id,
        evidence.agentId,
        evidence.candidateId,
        evidence.candidateDigest,
        evidence.suite,
        evidence.executor,
        evidence.environmentFingerprint,
        evidence.policyRevision,
        evidence.result,
        evidence.payloadDigest,
        evidence.evidenceDigest,
        JSON.stringify(evidence.reasonCodes),
        JSON.stringify(evidence.findings),
        evidence.expiresAt,
        JSON.stringify(encodeValidationEvidenceSnapshot(evidence)),
        evidence.createdBy,
        evidence.createdAt
      ]
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) return { evidence: toValidationEvidence(insertedRow), created: true };
    const existing = await this.findEvidenceByDigest(
      evidence.tenantId,
      evidence.candidateId,
      evidence.evidenceDigest
    );
    if (!existing)
      throw new AgentPlatformError(
        'validation_evidence_invalid',
        'validation evidence replay lookup failed'
      );
    return { evidence: existing, created: false };
  }

  async findEvidenceByDigest(
    tenantId: string,
    candidateId: string,
    evidenceDigest: string
  ): Promise<ValidationEvidenceRecord | null> {
    const result = await this.pool.query<EvidenceRow>(
      `SELECT * FROM agent_evidence
       WHERE tenant_id = $1 AND candidate_id = $2 AND evidence_digest = $3`,
      [tenantId, candidateId, evidenceDigest]
    );
    const row = result.rows[0];
    return row ? toValidationEvidence(row) : null;
  }

  async listEvidenceForEvaluation(
    tenantId: string,
    candidateId: string,
    environmentFingerprint: string
  ): Promise<ValidationEvidenceRecord[]> {
    const result = await this.pool.query<EvidenceRow>(
      `SELECT * FROM agent_evidence
       WHERE tenant_id=$1 AND candidate_id=$2 AND environment_fingerprint=$3
       ORDER BY suite, id LIMIT 65`,
      [tenantId, candidateId, environmentFingerprint]
    );
    return result.rows.map(toValidationEvidence);
  }

  async listEvidence(
    tenantId: string,
    agentId: string,
    candidateId: string
  ): Promise<ValidationEvidenceRecord[]> {
    const result = await this.pool.query<EvidenceRow>(
      `SELECT * FROM agent_evidence
       WHERE tenant_id = $1 AND agent_id = $2 AND candidate_id = $3
       ORDER BY created_at, id`,
      [tenantId, agentId, candidateId]
    );
    return result.rows.map(toValidationEvidence);
  }

  // P12c batch 6 (b-4e): installation desired configuration plane.
  async getInstallationConfiguration(
    tenantId: string,
    installationId: string,
    environmentId: string
  ): Promise<InstallationDesiredConfigurationRecord | null> {
    const result = await this.pool.query<InstallationConfigurationRow>(
      `SELECT * FROM agent_installation_configurations
       WHERE tenant_id = $1 AND installation_id = $2 AND environment_id = $3`,
      [tenantId, installationId, environmentId]
    );
    const row = result.rows[0];
    return row ? toInstallationDesiredConfiguration(row) : null;
  }

  /** Legacy PutInstallationConfiguration: INSERT ... ON CONFLICT ... WHERE generation = expected. */
  async putInstallationConfiguration(
    desired: InstallationDesiredConfigurationRecord,
    expectedGeneration: number
  ): Promise<void> {
    const result = await this.pool.query(
      `INSERT INTO agent_installation_configurations
         (tenant_id, installation_id, environment_id, generation, spec_digest, configuration,
          created_by, updated_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_id, installation_id, environment_id) DO UPDATE SET
         generation = EXCLUDED.generation,
         spec_digest = EXCLUDED.spec_digest,
         configuration = EXCLUDED.configuration,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at
       WHERE agent_installation_configurations.generation = $11`,
      [
        desired.tenantId,
        desired.installationId,
        desired.environmentId,
        desired.generation,
        desired.specDigest,
        JSON.stringify(encodeInstallationConfigurationBindings(desired.configuration)),
        desired.createdBy,
        desired.updatedBy,
        desired.createdAt,
        desired.updatedAt,
        expectedGeneration
      ]
    );
    if (result.rowCount === 0) {
      const current = await this.getInstallationConfiguration(
        desired.tenantId,
        desired.installationId,
        desired.environmentId
      );
      throw new AgentPlatformError(
        'installation_configuration_generation_conflict',
        `expected generation ${expectedGeneration}, current is ${current?.generation ?? 0}`
      );
    }
  }
}

interface WorkflowRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  tags: string[];
  version: string;
  idempotency_key: string | null;
  create_fingerprint: string | null;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface WorkflowDraftRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  spec: WorkflowSpec;
  digest: string;
  version: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface WorkflowEditorRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  draft_id: string;
  document: WorkflowEditorDocumentRecord['document'];
  view_digest: string;
  view_version: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface WorkflowRevisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  canonical_spec: WorkflowSpec;
  behavior_digest: string;
  revision_digest: string;
  candidate_id: string | null;
  decision_id: string | null;
  created_by: string;
  created_at: Date;
}

const toWorkflow = (row: WorkflowRow): WorkflowRecord => ({
  ...assetLocalization({ name: row.name, description: row.description, i18n: row.i18n }),
  id: row.id,
  tenantId: row.tenant_id,
  name: assetLocalization({ name: row.name }).name,
  description: assetLocalization({ description: row.description }).description,
  tags: row.tags,
  version: Number(row.version),
  idempotencyKey: row.idempotency_key,
  createFingerprint: row.create_fingerprint,
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toWorkflowDraft = (row: WorkflowDraftRow): WorkflowDraftRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  spec: row.spec,
  digest: row.digest,
  version: Number(row.version),
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toWorkflowEditor = (row: WorkflowEditorRow): WorkflowEditorDocumentRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  draftId: row.draft_id,
  document: row.document,
  viewDigest: row.view_digest,
  viewVersion: Number(row.view_version),
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toWorkflowRevision = (row: WorkflowRevisionRow): WorkflowRevisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  canonicalSpec: row.canonical_spec,
  behaviorDigest: row.behavior_digest,
  revisionDigest: row.revision_digest,
  candidateId: row.candidate_id,
  decisionId: row.decision_id,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface WorkflowSnapshotRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  purpose: 'admission' | 'debug';
  behavior_digest: string;
  view_digest: string;
  canonical_spec: unknown;
  created_by: string;
  created_at: Date;
}

interface WorkflowDebugRevisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  snapshot_id: string;
  behavior_digest: string;
  revision_digest: string;
  plan_digest: string;
  triggers: WorkflowDebugRuntimeRevisionRecord['triggers'];
  environment_id: string;
  candidate_id: string | null;
  plugin_resolution_digests: string[];
  created_by: string;
  created_at: Date;
  expires_at: Date;
}

interface WorkflowCandidateRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  snapshot_id: string;
  canonical_spec: unknown;
  behavior_digest: string;
  candidate_digest: string;
  compiler_version: string;
  schema_version: string;
  required_suites: string[];
  created_by: string;
  created_at: Date;
}

interface WorkflowEvidenceRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  candidate_id: string;
  candidate_digest: string;
  suite: string;
  result: 'passed' | 'failed' | 'inconclusive';
  reason_codes: string[];
  findings: WorkflowValidationEvidenceRecord['findings'];
  evidence_digest: string;
  created_by: string;
  created_at: Date;
}

interface WorkflowDecisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  candidate_id: string;
  candidate_digest: string;
  outcome: 'approved' | 'denied' | 'revoked';
  reason_codes: string[];
  decision_digest: string;
  supersedes_decision_id: string | null;
  created_by: string;
  created_at: Date;
}

interface WorkflowReleaseRow extends QueryResultRow {
  i18n?: import('@keeco/contracts').AssetI18n;
  id: string;
  tenant_id: string;
  workflow_id: string;
  revision_id: string;
  revision_digest: string;
  channel: WorkflowProductionReleaseRecord['channel'];
  release_notes: string;
  rollout_constraints: string[];
  environment_id: string;
  execution_mode: WorkflowProductionReleaseRecord['executionMode'];
  provider_id: string | null;
  external_route_ref: string | null;
  release_digest: string;
  created_by: string;
  created_at: Date;
}

interface WorkflowRevocationRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  release_id: string;
  reason_code: string;
  created_by: string;
  created_at: Date;
}

interface WorkflowRuntimeRevisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  release_id: string;
  revision_id: string;
  revision_digest: string;
  deployment_revision_id: string;
  deployment_revision_digest: string;
  plan_digest: string;
  revision_digest_value: string;
  composition_revision_id: string;
  composition_revision_digest: string;
  plugin_resolution_digests: string[];
  created_at: Date;
}

const toWorkflowSnapshot = (row: WorkflowSnapshotRow): WorkflowAuthoringSnapshotRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  purpose: row.purpose,
  behaviorDigest: row.behavior_digest,
  viewDigest: row.view_digest,
  ...(row.canonical_spec !== null ? { canonicalSpec: row.canonical_spec } : {}),
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface AgentSnapshotRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  purpose: 'admission' | 'debug';
  behavior_digest: string;
  authority_digest: string;
  workflow_bindings: Record<string, unknown>[];
  capability_resolutions: unknown[];
  view_digest: string;
  canonical_spec: unknown;
  created_by: string;
  created_at: Date;
}

const toAgentSnapshot = (row: AgentSnapshotRow): AgentAuthoringSnapshotRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  purpose: row.purpose,
  behaviorDigest: row.behavior_digest,
  authorityDigest: row.authority_digest,
  workflowBindings: row.workflow_bindings ?? [],
  capabilityResolutions: (row.capability_resolutions ?? []).map((seal) =>
    decodeAgentDebugPluginSeal(seal, {
      tenantId: row.tenant_id,
      agentId: row.agent_id,
      snapshotId: row.id
    })
  ),
  viewDigest: row.view_digest,
  canonicalSpec: (row.canonical_spec ?? undefined) as AgentSpec | undefined,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowDebugRevision = (
  row: WorkflowDebugRevisionRow
): WorkflowDebugRuntimeRevisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  snapshotId: row.snapshot_id,
  behaviorDigest: row.behavior_digest,
  revisionDigest: row.revision_digest,
  planDigest: row.plan_digest,
  triggers: row.triggers,
  environmentId: row.environment_id,
  ...(row.candidate_id
    ? { candidateId: row.candidate_id, pluginResolutionDigests: row.plugin_resolution_digests }
    : {}),
  createdBy: row.created_by,
  createdAt: row.created_at,
  expiresAt: row.expires_at
});

const toWorkflowCandidate = (row: WorkflowCandidateRow): WorkflowCandidateRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  snapshotId: row.snapshot_id,
  canonicalSpec: row.canonical_spec,
  behaviorDigest: row.behavior_digest,
  candidateDigest: row.candidate_digest,
  compilerVersion: row.compiler_version,
  schemaVersion: row.schema_version,
  requiredSuites: row.required_suites,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowEvidence = (row: WorkflowEvidenceRow): WorkflowValidationEvidenceRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  candidateId: row.candidate_id,
  candidateDigest: row.candidate_digest,
  suite: row.suite,
  result: row.result,
  reasonCodes: row.reason_codes,
  findings: row.findings,
  evidenceDigest: row.evidence_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowDecision = (row: WorkflowDecisionRow): WorkflowAdmissionDecisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  candidateId: row.candidate_id,
  candidateDigest: row.candidate_digest,
  outcome: row.outcome,
  reasonCodes: row.reason_codes,
  decisionDigest: row.decision_digest,
  supersedesDecisionId: row.supersedes_decision_id,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowRelease = (row: WorkflowReleaseRow): WorkflowProductionReleaseRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  revisionId: row.revision_id,
  revisionDigest: row.revision_digest,
  channel: row.channel,
  releaseNotes: row.release_notes,
  ...(row.i18n ? { i18n: row.i18n } : {}),
  rolloutConstraints: row.rollout_constraints,
  environmentId: row.environment_id,
  executionMode: row.execution_mode,
  providerId: row.provider_id,
  externalRouteRef: row.external_route_ref,
  releaseDigest: row.release_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowRevocation = (row: WorkflowRevocationRow): WorkflowReleaseRevocationRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  releaseId: row.release_id,
  reasonCode: row.reason_code,
  createdBy: row.created_by,
  createdAt: row.created_at
});

const toWorkflowRuntimeRevision = (
  row: WorkflowRuntimeRevisionRow
): WorkflowRuntimeRevisionRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workflowId: row.workflow_id,
  releaseId: row.release_id,
  revisionId: row.revision_id,
  revisionDigest: row.revision_digest,
  deploymentRevisionId: row.deployment_revision_id,
  deploymentRevisionDigest: row.deployment_revision_digest,
  planDigest: row.plan_digest,
  runtimeRevisionDigest: row.revision_digest_value,
  compositionRevisionId: row.composition_revision_id,
  compositionRevisionDigest: row.composition_revision_digest,
  pluginResolutionDigests: row.plugin_resolution_digests,
  createdAt: row.created_at
});

// ---------------------------------------------------------------------------
// P12c batch 6 (b-1): construction rows
// ---------------------------------------------------------------------------

interface ConstructionRunRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  status: ConstructionStatus;
  candidate_id: string | null;
  attempt_count: string;
  next_attempt_at: Date;
  fence_token: string;
  last_error_code: string | null;
  source_snapshot_id: string | null;
  idempotency_key: string | null;
  idempotency_fingerprint: string | null;
  version: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

const toConstructionRun = (row: ConstructionRunRow): ConstructionRun => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  status: row.status,
  candidateId: row.candidate_id,
  attemptCount: Number(row.attempt_count),
  nextAttemptAt: row.next_attempt_at,
  fenceToken: Number(row.fence_token),
  lastErrorCode: row.last_error_code,
  sourceSnapshotId: row.source_snapshot_id,
  idempotencyKey: row.idempotency_key,
  idempotencyFingerprint: row.idempotency_fingerprint,
  version: Number(row.version),
  createdBy: row.created_by,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toConstructionInput = (row: ConstructionInputRow): ConstructionInput => ({
  id: row.id,
  tenantId: row.tenant_id,
  runId: row.run_id,
  agentId: row.agent_id,
  baseDraftVersion: Number(row.base_draft_version),
  source: unmarshalConstructionSource(JSON.stringify(row.source_payload)),
  sourceDigest: row.source_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface ConstructionInputRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  run_id: string;
  agent_id: string;
  base_draft_version: string;
  source_kind: string;
  source_version: string;
  source_payload: unknown;
  source_digest: string;
  created_by: string;
  created_at: Date;
}

interface ConstructionOutputRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  run_id: string;
  agent_id: string;
  source_snapshot_id: string;
  adapter_kind: SourceKind;
  adapter_version: string;
  draft_spec: AgentSpec;
  canonical_digest: string | null;
  report: ConstructionConversionPersistence['output']['report'];
  report_digest: string;
  outcome: 'converted' | 'needs_resolution';
  created_by: string;
  created_at: Date;
}

const toConstructionOutput = (
  row: ConstructionOutputRow
): ConstructionConversionPersistence['output'] => ({
  id: row.id,
  tenantId: row.tenant_id,
  runId: row.run_id,
  agentId: row.agent_id,
  sourceSnapshotId: row.source_snapshot_id,
  adapterKind: row.adapter_kind,
  adapterVersion: row.adapter_version,
  draftSpec: row.draft_spec,
  canonicalDigest: row.canonical_digest,
  report: row.report,
  reportDigest: row.report_digest,
  outcome: row.outcome,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface ResolutionItemRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  run_id: string;
  code: string;
  path: string;
  source_element_id: string;
  message: string;
  created_at: Date;
}

const toResolutionItem = (
  row: ResolutionItemRow
): ConstructionConversionPersistence['resolutionItems'][number] => ({
  id: row.id,
  tenantId: row.tenant_id,
  runId: row.run_id,
  code: row.code,
  path: row.path,
  sourceElementId: row.source_element_id,
  message: row.message,
  createdAt: row.created_at
});

interface ConstructionStepRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  run_id: string;
  stage: ConstructionStatus;
  outcome: ConstructionStepEvidence['outcome'];
  attempt: string;
  fence_token: string;
  input_digest: string;
  output_digest: string;
  reason_codes: string[];
  occurred_at: Date;
}

const toConstructionStep = (row: ConstructionStepRow): ConstructionStepEvidence => ({
  id: row.id,
  tenantId: row.tenant_id,
  runId: row.run_id,
  stage: row.stage,
  outcome: row.outcome,
  attempt: Number(row.attempt),
  fenceToken: Number(row.fence_token),
  inputDigest: row.input_digest,
  outputDigest: row.output_digest,
  reasonCodes: row.reason_codes,
  occurredAt: row.occurred_at
});

interface SourceSnapshotRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  source_kind: SourceKind;
  source_version: string;
  provenance_digest: string;
  content_digest: string;
  diagnostic_codes: string[];
  retrieved_at: Date;
  created_by: string;
  created_at: Date;
}

const toSourceSnapshot = (row: SourceSnapshotRow): SourceSnapshot => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  sourceKind: row.source_kind,
  sourceVersion: row.source_version,
  provenanceDigest: row.provenance_digest,
  contentDigest: row.content_digest,
  diagnosticCodes: row.diagnostic_codes,
  retrievedAt: row.retrieved_at,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface CandidateSourceRow extends QueryResultRow {
  tenant_id: string;
  run_id: string;
  agent_id: string;
  candidate_id: string;
  source_snapshot_id: string;
  created_at: Date;
}

interface ArtifactRevisionRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  source_kind: 'native' | 'git' | 'oci';
  native_bundle: string | null;
  source_revision: string;
  source_digest: string;
  build_request_digest: string;
  build_plan_digest: string;
  artifact_reference: string;
  artifact_digest: string;
  runtime_manifest: string;
  manifest_digest: string;
  evidence: ArtifactRevision['evidence'];
  inspection_checks: ArtifactRevision['inspectionChecks'];
  policy_revision: string;
  environment_fingerprint: string;
  builder_identity: string;
  revision_digest: string;
  created_by: string;
  created_at: Date;
}

const toArtifactRevision = (row: ArtifactRevisionRow): ArtifactRevision => ({
  id: row.id,
  tenantId: row.tenant_id,
  agentId: row.agent_id,
  sourceKind: row.source_kind,
  ...(row.native_bundle !== null && row.native_bundle !== undefined
    ? { nativeBundle: row.native_bundle }
    : {}),
  sourceRevision: row.source_revision,
  sourceDigest: row.source_digest,
  buildRequestDigest: row.build_request_digest,
  buildPlanDigest: row.build_plan_digest,
  artifactReference: row.artifact_reference,
  artifactDigest: row.artifact_digest,
  runtimeManifest: row.runtime_manifest,
  manifestDigest: row.manifest_digest,
  evidence: row.evidence,
  inspectionChecks: row.inspection_checks,
  policyRevision: row.policy_revision,
  environmentFingerprint: row.environment_fingerprint,
  builderIdentity: row.builder_identity,
  revisionDigest: row.revision_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

// P12c batch 6 (b-4b): plugin resolution rows. Provider `revoked` stays false
// until the P10 revocation plane lands; no write path can set it today.
interface PluginDefinitionRow extends QueryResultRow {
  id: string;
  key: string;
  interface_schema_digest: string;
  operations: string[];
  revision_digest: string;
  created_by: string;
  created_at: Date;
}

const toPluginDefinition = (row: PluginDefinitionRow): PluginDefinitionRecord => ({
  id: row.id,
  key: row.key,
  interfaceSchemaDigest: row.interface_schema_digest,
  operations: row.operations,
  revisionDigest: row.revision_digest,
  createdBy: row.created_by,
  createdAt: row.created_at
});

interface PluginProviderRow extends QueryResultRow {
  tenant_id: string;
  id: string;
  plugin_definition_id: string;
  source_id: string;
  source_revision_id: string;
  source_revision_digest: string;
  provider_kind: string;
  provider_protocol: string;
  snapshot: unknown;
  revision_digest: string;
  created_by: string;
  created_at: Date;
}

const toPluginProviderRevision = (row: PluginProviderRow): PluginProviderRevisionRecord =>
  decodePluginProviderRevisionSnapshot(row.snapshot, {
    tenantId: row.tenant_id,
    id: row.id,
    revisionDigest: row.revision_digest,
    revoked: false,
    createdBy: row.created_by,
    createdAt: row.created_at
  });

interface PluginResolutionRow extends QueryResultRow {
  tenant_id: string;
  id: string;
  agent_id: string;
  candidate_id: string;
  binding_id: string;
  provider_revision_id: string;
  snapshot: unknown;
  resolution_digest: string;
  created_by: string;
  created_at: Date;
}

const toPluginResolution = (row: PluginResolutionRow): PluginResolutionRecord =>
  decodePluginResolutionSnapshot(row.snapshot, {
    id: row.id,
    resolutionDigest: row.resolution_digest,
    createdBy: row.created_by,
    createdAt: row.created_at
  });

interface WorkflowPluginResolutionRow extends QueryResultRow {
  tenant_id: string;
  id: string;
  workflow_id: string;
  candidate_id: string;
  binding_id: string;
  provider_revision_id: string;
  snapshot: unknown;
  resolution_digest: string;
  created_by: string;
  created_at: Date;
}

const toWorkflowPluginResolution = (
  row: WorkflowPluginResolutionRow
): WorkflowPluginResolutionRecord => {
  const resolution = decodeWorkflowPluginResolutionSnapshot(row.snapshot, {
    id: row.id,
    resolutionDigest: row.resolution_digest,
    createdBy: row.created_by,
    createdAt: row.created_at
  });
  if (
    resolution.tenantId !== row.tenant_id ||
    resolution.workflowId !== row.workflow_id ||
    resolution.candidateId !== row.candidate_id ||
    resolution.bindingId !== row.binding_id ||
    resolution.providerRevisionId !== row.provider_revision_id
  )
    throw new AgentPlatformError(
      'plugin_definition_mismatch',
      'Workflow plugin resolution row does not match its sealed snapshot.'
    );
  return resolution;
};

// P12c batch 6 (b-4c): candidate configuration resolution rows; snapshot
// decode re-derives and re-checks the closure digest on every read.
interface CandidateConfigurationRow extends QueryResultRow {
  tenant_id: string;
  id: string;
  agent_id: string;
  candidate_id: string;
  candidate_digest: string;
  artifact_revision_id: string;
  artifact_revision_digest: string;
  closure_digest: string;
  snapshot: unknown;
  created_by: string;
  created_at: Date;
}

const toCandidateConfigurationResolution = (
  row: CandidateConfigurationRow
): CandidateConfigurationResolutionRecord => decodeCandidateConfigurationSnapshot(row.snapshot);

interface EvidenceRow extends QueryResultRow {
  evidence_digest: string;
  snapshot: unknown;
}

const toValidationEvidence = (row: EvidenceRow): ValidationEvidenceRecord =>
  decodeValidationEvidenceSnapshot(row.snapshot, row.evidence_digest);

interface InstallationConfigurationRow extends QueryResultRow {
  tenant_id: string;
  installation_id: string;
  environment_id: string;
  generation: string;
  spec_digest: string;
  configuration: unknown;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

/** Legacy wire: empty value/secretRef keys are omitted in the jsonb payload. */
const encodeInstallationConfigurationBindings = (
  bindings: readonly InstallationConfigurationBinding[]
): Record<string, string>[] =>
  bindings.map((binding) => ({
    name: binding.name,
    ...(binding.value !== '' ? { value: binding.value } : {}),
    ...(binding.secretRef !== '' ? { secretRef: binding.secretRef } : {})
  }));

const toInstallationDesiredConfiguration = (
  row: InstallationConfigurationRow
): InstallationDesiredConfigurationRecord => {
  const raw =
    typeof row.configuration === 'string' ? JSON.parse(row.configuration) : row.configuration;
  const bindings: InstallationConfigurationBinding[] = Array.isArray(raw)
    ? raw.map((entry) => ({
        name: String((entry as Record<string, unknown>)['name'] ?? ''),
        value: String((entry as Record<string, unknown>)['value'] ?? ''),
        secretRef: String((entry as Record<string, unknown>)['secretRef'] ?? '')
      }))
    : [];
  return {
    tenantId: row.tenant_id,
    installationId: row.installation_id,
    environmentId: row.environment_id,
    generation: Number(row.generation),
    specDigest: row.spec_digest,
    configuration: bindings,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
};
