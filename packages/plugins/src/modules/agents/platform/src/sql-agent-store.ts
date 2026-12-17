import { SqlAuthorizationAuditStore } from '@keeco/identity';
import {
  StorageEngineError,
  type CommitFence,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  existingAdmissionRevision,
  prepareAdmissionCommit,
  type AdmissionCommit
} from './admission-commit.js';
import type { CandidateConfigurationResolutionRecord } from './candidate-configuration.js';
import { candidateWithValidatedSource, validateCandidateSourceCommit } from './candidate-source.js';
import {
  isTerminalConstructionStatus,
  validConstructionTransition,
  type AdvanceConstructionCommand,
  type ArtifactRevision,
  type CandidateArtifactBinding,
  type CandidateSourceBinding,
  type CompleteConstructionCommand,
  type ConstructionArtifactBinding,
  type ConstructionConversionPersistence,
  type ConstructionInput,
  type ConstructionRun,
  type ConstructionRunSummary,
  type ConstructionStepEvidence,
  type RetryConstructionCommand,
  type SourceKind,
  type SourceSnapshot
} from './construction.js';
import {
  readAgentCreationEvidence,
  validateAgentCreationCommit,
  type AgentCreationEvidence
} from './creation-evidence.js';
import { draftTextBackup, migrateDraftText } from './draft-text.js';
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
  agentDerivationSourceSchema,
  initialDraftSourceEvidence,
  preserveDraftSource,
  type AgentDerivationSource,
  type DraftConstructionSource
} from './source-evidence.js';
import type { AgentSpec } from './spec.js';
import {
  agentAdmissionDecisionsTable,
  agentArtifactRevisionsTable,
  agentCandidatesTable,
  agentConstructionInputsTable,
  agentConstructionOutputsTable,
  agentConstructionResolutionItemsTable,
  agentConstructionRunsTable,
  agentConstructionStepEvidenceTable,
  agentDraftsTable,
  agentEditorDocumentsTable,
  agentEvidenceTable,
  agentInstallationsTable,
  agentReleaseRevocationsTable,
  agentReleasesTable,
  agentRevisionsTable,
  agentRowInserts,
  agentRows,
  agentSourceSnapshotsTable,
  agentsTable,
  agentCandidateConfigurationResolutionsTable,
  iso,
  selected,
  type Row
} from './sql-agent-tables.js';
import {
  SqlWorkflowStore,
  type SqlWorkflowMethods,
  type SqlWorkflowStoreOptions
} from './sql-workflow-store.js';
import type {
  AgentDeletionCounts,
  AgentDeletionSummary,
  AgentPlatformStore,
  AuthoringListOptions
} from './store.js';
import {
  AgentPlatformError,
  type AgentDraftRecord,
  type AgentRecord,
  type AgentRevisionRecord,
  type DraftEditorDocumentRecord
} from './types.js';
import type { ValidationEvidenceRecord } from './validation-evidence.js';

type Query = Pick<StorageTransaction, 'query'>;

const agentColumns = selected(agentsTable);
const draftColumns = selected(agentDraftsTable);
const editorColumns = selected(agentEditorDocumentsTable);
const revisionColumns = selected(agentRevisionsTable);
const candidateColumns = selected(agentCandidatesTable);
const decisionColumns = selected(agentAdmissionDecisionsTable);
const releaseColumns = selected(agentReleasesTable);
const revocationColumns = selected(agentReleaseRevocationsTable);
const installationColumns = selected(agentInstallationsTable);
const snapshotColumns = selected(agentSourceSnapshotsTable);
const runColumns = selected(agentConstructionRunsTable);
const inputColumns = selected(agentConstructionInputsTable);
const outputColumns = selected(agentConstructionOutputsTable);
const itemColumns = selected(agentConstructionResolutionItemsTable);
const stepColumns = selected(agentConstructionStepEvidenceTable);
const artifactColumns = selected(agentArtifactRevisionsTable);
const configurationColumns = selected(agentCandidateConfigurationResolutionsTable);
const evidenceColumns = selected(agentEvidenceTable);

const defaultI18n = { defaultLocale: 'zh-CN', translations: {} };

const returning = (statement: EngineStatement, conflict: string, columns: string) => ({
  sql: `${statement.sql} ON CONFLICT (${conflict}) DO NOTHING RETURNING ${columns}`,
  params: statement.params ?? []
});

const expectationFailed = (error: unknown): boolean =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/** True when the selected row exists; it then stays as read until the transaction ends. */
async function guarded(tx: StorageTransaction, sql: string, params: EngineValue[]) {
  try {
    await tx.guard([{ sql, params, expectRows: 1 }]);
    return true;
  } catch (error) {
    if (expectationFailed(error)) return false;
    throw error;
  }
}

async function one(db: Query, sql: string, params: readonly EngineValue[]): Promise<Row | null> {
  return (await db.query(sql, params)).rows[0] ?? null;
}

async function run(db: Query, statement: EngineStatement) {
  return db.query(statement.sql, statement.params);
}

const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : JSON.parse(String(value));

const deletionCounts = (row: Row): AgentDeletionCounts => ({
  releases: Number(row['releases'] ?? 0),
  installations: Number(row['installations'] ?? 0),
  candidates: Number(row['candidates'] ?? 0),
  constructionRuns: Number(row['construction_runs'] ?? 0),
  revisions: Number(row['revisions'] ?? 0)
});

/** The key the earlier PostgreSQL writers hashed for the same advisory lock. */
const nativeConstructionLock = (tenantId: string, idempotencyKey: string): string =>
  JSON.stringify(['native-construction', tenantId, idempotencyKey]);
/** Serializes native builds of one draft so a repeated build replays the first candidate. */
const nativeBuildLock = (tenantId: string, agentId: string): string =>
  JSON.stringify(['agent-native-build', tenantId, agentId]);
/** Serializes the admission decisions of one candidate. */
const candidateDecisionLock = (tenantId: string, candidateId: string): string =>
  JSON.stringify(['agent-candidate-decisions', tenantId, candidateId]);

function licenseFromRow(row: Row, tenantId: string, id: string): AgentServiceLicense {
  const license = validateServiceLicense(json(row['payload']));
  if (
    license.id !== id ||
    license.scope.tenantId !== tenantId ||
    license.scope.userId !== String(row['user_id']) ||
    license.agentId !== String(row['agent_id']) ||
    license.idempotencyKey !== String(row['idempotency_key'])
  )
    throw new AgentPlatformError('agent_service_license_invalid', 'License index mismatch');
  return license;
}

const licenseColumns = 'id, user_id, agent_id, idempotency_key, CAST(payload AS TEXT) AS payload';

export type SqlAgentMethods = SqlWorkflowMethods &
  Omit<
    AgentPlatformStore,
    | keyof SqlWorkflowMethods
    | 'withReadCommitGuard'
    | 'insertAgentSnapshot'
    | 'getAgentSnapshot'
    | 'purgeExpiredDebugSnapshots'
    | 'insertWorkflowDebugRevision'
    | 'getWorkflowDebugRevision'
    | 'findWorkflowDebugRevisionByDigest'
    | 'getInstallationConfiguration'
    | 'putInstallationConfiguration'
    | 'createOrGetPluginDefinition'
    | 'getPluginDefinitionByDigest'
    | 'createOrGetPluginProviderRevision'
    | 'getPluginProviderRevision'
    | 'createOrGetPluginResolution'
    | 'createOrGetPluginResolutionsBatch'
    | 'listPluginResolutions'
  >;

export interface SqlAgentStoreOptions extends SqlWorkflowStoreOptions {
  /** Only a host that can hold every commit of a consumer to its reads offers guarded consumption. */
  readonly readCommitFence?: CommitFence;
}

/** Agent authoring, admission, publication, construction and service licenses on any engine. */
export class SqlAgentStore extends SqlWorkflowStore implements SqlAgentMethods {
  readonly withReadCommitGuard?: <T>(tenantId: string, task: () => Promise<T>) => Promise<T>;

  constructor(engine: StorageEngine, options: SqlAgentStoreOptions) {
    super(engine, options);
    const fence = options.readCommitFence;
    if (fence)
      this.withReadCommitGuard = async (tenantId, task) => {
        const row = await one(
          engine,
          'SELECT revision FROM agent_publication_revisions WHERE tenant_id = ?',
          [tenantId]
        );
        // An absent row is observed as absent: the first write for the tenant creates it.
        return fence(
          [
            row
              ? {
                  sql: 'SELECT revision FROM agent_publication_revisions WHERE tenant_id = ? AND revision = ?',
                  params: [tenantId, Number(row['revision'])],
                  expectRows: 1
                }
              : {
                  sql: 'SELECT revision FROM agent_publication_revisions WHERE tenant_id = ?',
                  params: [tenantId],
                  expectRows: 0
                }
          ],
          task
        );
      };
  }

  /**
   * Every writer of a table a guarded publication consumer reads includes these
   * in its transaction. Without a fence nothing reads the revision, so writers
   * leave it alone.
   */
  private bump(tenantId: string): EngineStatement[] {
    if (!this.withReadCommitGuard) return [];
    return [
      {
        sql: `INSERT INTO agent_publication_revisions (tenant_id, revision) VALUES (?, 1)
              ON CONFLICT (tenant_id) DO UPDATE SET revision = agent_publication_revisions.revision + 1`,
        params: [tenantId]
      }
    ];
  }

  private async advance(tx: Query, tenantId: string) {
    for (const statement of this.bump(tenantId)) await run(tx, statement);
  }

  private async readDecision(record: AgentServiceLicense | AgentServiceLicenseRevocation) {
    // Authorization decisions are append-only, so they need no hold inside the transaction.
    return new SqlAuthorizationAuditStore(this.engine).readDecision(
      record.scope,
      record.decisionId
    );
  }

  /** Holds every ancestor of `record`: revoking one writes its row, which waits for this hold. */
  private async holdLicenseParents(tx: StorageTransaction, record: AgentServiceLicense) {
    if (!record.parent) return;
    await readServiceLicenseChain(
      {
        getServiceLicense: async (tenantId, id) => {
          const where = 'FROM agent_service_licenses WHERE tenant_id = ? AND id = ?';
          if (!(await guarded(tx, `SELECT id ${where}`, [tenantId, id]))) return null;
          const row = await one(tx, `SELECT ${licenseColumns} ${where}`, [tenantId, id]);
          return row ? licenseFromRow(row, tenantId, id) : null;
        },
        getServiceLicenseRevocation: async (tenantId, licenseId) => {
          const row = await one(
            tx,
            `SELECT CAST(payload AS TEXT) AS payload FROM agent_service_license_revocations
             WHERE tenant_id = ? AND license_id = ?`,
            [tenantId, licenseId]
          );
          if (!row) return null;
          const receipt = validateServiceLicenseRevocation(json(row['payload']));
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

  /**
   * Writes the license row so that every other revocation, replacement or
   * child license of it waits until this transaction ends.
   */
  private async takeLicense(
    tx: StorageTransaction,
    tenantId: string,
    id: string
  ): Promise<AgentServiceLicense | null> {
    await tx.query(
      'UPDATE agent_service_licenses SET user_id = user_id WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    const row = await one(
      tx,
      `SELECT ${licenseColumns} FROM agent_service_licenses WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? licenseFromRow(row, tenantId, id) : null;
  }

  /** The candidate and creation root a license binds, held until the license commits. */
  private async licenseBinding(tx: StorageTransaction, record: AgentServiceLicense) {
    const { tenantId } = record.scope;
    const candidate = (await guarded(
      tx,
      'SELECT id FROM agent_candidates WHERE tenant_id = ? AND id = ?',
      [tenantId, record.candidateId]
    ))
      ? await this.readCandidate(tx, tenantId, record.candidateId)
      : null;
    const root = (await guarded(
      tx,
      'SELECT id FROM agent_creation_evidence WHERE tenant_id = ? AND agent_id = ?',
      [tenantId, record.agentId]
    ))
      ? await one(
          tx,
          `SELECT CAST(payload AS TEXT) AS payload FROM agent_creation_evidence
           WHERE tenant_id = ? AND agent_id = ?`,
          [tenantId, record.agentId]
        )
      : null;
    assertServiceLicenseBinding(
      record,
      candidate,
      root ? readAgentCreationEvidence(json(root['payload']), tenantId, record.agentId) : null
    );
  }

  async replaceServiceLicense(
    raw: AgentServiceLicense,
    rawRevocation: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    const revocation = validateServiceLicenseRevocation(rawRevocation);
    const audit = await this.readDecision(record);
    return this.engine.transact(async (tx) => {
      const old = await this.takeLicense(tx, record.scope.tenantId, revocation.licenseId);
      assertServiceLicenseReplacement(old, record, revocation);
      assertServiceLicenseAudit(record, audit);
      assertServiceLicenseAudit(revocation, audit);
      await this.holdLicenseParents(tx, record);
      const prior = await one(
        tx,
        `SELECT CAST(payload AS TEXT) AS payload FROM agent_service_license_revocations
         WHERE tenant_id = ? AND license_id = ?`,
        [record.scope.tenantId, revocation.licenseId]
      );
      const existingRow = await one(
        tx,
        `SELECT CAST(payload AS TEXT) AS payload FROM agent_service_licenses
         WHERE tenant_id = ? AND idempotency_key = ?`,
        [record.scope.tenantId, record.idempotencyKey]
      );
      if (existingRow) {
        const existing = validateServiceLicense(json(existingRow['payload']));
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
          prior ? validateServiceLicenseRevocation(json(prior['payload'])) : null
        );
        return existing;
      }
      if (prior)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License was already revoked or replaced'
        );
      await this.licenseBinding(tx, record);
      const inserted = await run(
        tx,
        returning(agentRowInserts.serviceLicense(record), 'tenant_id, idempotency_key', 'id')
      );
      if (!inserted.rows.length)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License idempotency conflict'
        );
      await run(tx, agentRowInserts.serviceLicenseRevocation(revocation));
      return record;
    });
  }

  async insertServiceLicense(raw: AgentServiceLicense): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    if (record.supersedes)
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Replacement requires an atomic receipt'
      );
    const audit = await this.readDecision(record);
    return this.engine.transact(async (tx) => {
      await this.holdLicenseParents(tx, record);
      await this.licenseBinding(tx, record);
      assertServiceLicenseAudit(record, audit);
      const inserted = await run(
        tx,
        returning(agentRowInserts.serviceLicense(record), 'tenant_id, idempotency_key', 'id')
      );
      if (inserted.rows.length) return record;
      const row = await one(
        tx,
        `SELECT CAST(payload AS TEXT) AS payload FROM agent_service_licenses
         WHERE tenant_id = ? AND idempotency_key = ?`,
        [record.scope.tenantId, record.idempotencyKey]
      );
      const existing = validateServiceLicense(json(row?.['payload']));
      if (existing.commandDigest !== record.commandDigest)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License idempotency conflict'
        );
      return existing;
    });
  }

  async getServiceLicense(tenantId: string, id: string): Promise<AgentServiceLicense | null> {
    const row = await one(
      this.engine,
      `SELECT ${licenseColumns} FROM agent_service_licenses WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? licenseFromRow(row, tenantId, id) : null;
  }

  async findServiceLicenseByKey(
    tenantId: string,
    key: string
  ): Promise<AgentServiceLicense | null> {
    const row = await one(
      this.engine,
      'SELECT id FROM agent_service_licenses WHERE tenant_id = ? AND idempotency_key = ?',
      [tenantId, key]
    );
    const result = row ? await this.getServiceLicense(tenantId, String(row['id'])) : null;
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
    const audit = await this.readDecision(record);
    return this.engine.transact(async (tx) => {
      const license = await this.takeLicense(tx, record.scope.tenantId, record.licenseId);
      if (
        !license ||
        license.contentDigest !== record.licenseDigest ||
        license.scope.userId !== record.scope.userId
      )
        throw new AgentPlatformError(
          'agent_service_license_invalid',
          'Revocation does not bind the license'
        );
      assertServiceLicenseAudit(record, audit);
      const inserted = await run(
        tx,
        returning(agentRowInserts.serviceLicenseRevocation(record), 'tenant_id, license_id', 'id')
      );
      if (inserted.rows.length) return record;
      const row = await one(
        tx,
        `SELECT CAST(payload AS TEXT) AS payload FROM agent_service_license_revocations
         WHERE tenant_id = ? AND license_id = ?`,
        [record.scope.tenantId, record.licenseId]
      );
      return validateServiceLicenseRevocation(json(row?.['payload']));
    });
  }

  async getServiceLicenseRevocation(
    tenantId: string,
    licenseId: string
  ): Promise<AgentServiceLicenseRevocation | null> {
    const row = await one(
      this.engine,
      `SELECT id, user_id, CAST(payload AS TEXT) AS payload FROM agent_service_license_revocations
       WHERE tenant_id = ? AND license_id = ?`,
      [tenantId, licenseId]
    );
    if (!row) return null;
    const record = validateServiceLicenseRevocation(json(row['payload']));
    if (
      record.scope.tenantId !== tenantId ||
      record.licenseId !== licenseId ||
      record.id !== String(row['id']) ||
      record.scope.userId !== String(row['user_id'])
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
    const evidence = creation ? validateAgentCreationCommit(agent, draft, editor, creation) : null;
    const reference = upstream ? agentDerivationSourceSchema.parse(upstream) : undefined;
    await this.engine.transact(async (tx) => {
      const candidate =
        reference &&
        (await guarded(tx, 'SELECT id FROM agent_candidates WHERE tenant_id = ? AND id = ?', [
          agent.tenantId,
          reference.id
        ]))
          ? await this.readCandidate(tx, agent.tenantId, reference.id)
          : undefined;
      if (reference && (!candidate || candidate.candidateDigest !== reference.digest))
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Upstream candidate changed or is missing'
        );
      const sourceEvidence = initialDraftSourceEvidence(draft, evidence, candidate ?? undefined);
      const created = await run(
        tx,
        returning(agentRowInserts.agent(agent), 'tenant_id, idempotency_key', 'id')
      );
      if (!created.rows.length)
        throw new AgentPlatformError('agent_idempotency_conflict', 'Creation key already exists');
      await run(tx, agentRowInserts.draft({ ...draft, sourceEvidence }));
      await run(tx, agentRowInserts.editor(editor));
      if (evidence) await run(tx, agentRowInserts.creationEvidence(evidence));
      await this.advance(tx, agent.tenantId);
    });
  }

  async getAgent(tenantId: string, id: string): Promise<AgentRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${agentColumns} FROM agents WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.agent(row) : null;
  }

  async getCreationEvidence(
    tenantId: string,
    agentId: string
  ): Promise<AgentCreationEvidence | null> {
    const row = await one(
      this.engine,
      `SELECT CAST(payload AS TEXT) AS payload FROM agent_creation_evidence
       WHERE tenant_id = ? AND agent_id = ?`,
      [tenantId, agentId]
    );
    return row ? readAgentCreationEvidence(json(row['payload']), tenantId, agentId) : null;
  }

  async findAgentByIdempotencyKey(tenantId: string, key: string): Promise<AgentRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${agentColumns} FROM agents WHERE tenant_id = ? AND idempotency_key = ?`,
      [tenantId, key]
    );
    return row ? agentRows.agent(row) : null;
  }

  async listAgents(tenantId: string, options: AuthoringListOptions = {}): Promise<AgentRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const createdBy = options.createdBy ?? null;
    const beforeId = options.beforeId ?? null;
    const { rows } = await this.engine.query(
      `SELECT ${agentColumns} FROM agents WHERE tenant_id = ?
       AND (CAST(? AS TEXT) IS NULL OR created_by = ?)
       AND (CAST(? AS TEXT) IS NULL OR id < ?)
       ORDER BY ${options.order === 'id' ? 'id DESC' : 'updated_at DESC, id DESC'} LIMIT ?`,
      [tenantId, createdBy, createdBy, beforeId, beforeId, limit]
    );
    return rows.map(agentRows.agent);
  }

  async previewAgentDeletion(tenantId: string, agentId: string): Promise<AgentDeletionCounts> {
    const row = await one(
      this.engine,
      `SELECT
         (SELECT count(*) FROM agent_releases WHERE tenant_id = ? AND agent_id = ?) AS releases,
         (SELECT count(*) FROM agent_installations WHERE tenant_id = ? AND agent_id = ?) AS installations,
         (SELECT count(*) FROM agent_candidates WHERE tenant_id = ? AND agent_id = ?) AS candidates,
         (SELECT count(*) FROM agent_construction_runs WHERE tenant_id = ? AND agent_id = ?) AS construction_runs,
         (SELECT count(*) FROM agent_revisions WHERE tenant_id = ? AND agent_id = ?) AS revisions`,
      [
        tenantId,
        agentId,
        tenantId,
        agentId,
        tenantId,
        agentId,
        tenantId,
        agentId,
        tenantId,
        agentId
      ]
    );
    return deletionCounts(row ?? {});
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
    const deletedAt = iso(new Date());
    const deletionScope =
      'SELECT count(*) FROM agent_releases WHERE tenant_id = ? AND agent_id = ?';
    return this.engine.transact(async (tx) => {
      const counts =
        (await one(
          tx,
          `SELECT
               (${deletionScope}) AS releases,
               (SELECT count(*) FROM agent_installations WHERE tenant_id = ? AND agent_id = ?) AS installations,
               (SELECT count(*) FROM agent_candidates WHERE tenant_id = ? AND agent_id = ?) AS candidates,
               (SELECT count(*) FROM agent_construction_runs WHERE tenant_id = ? AND agent_id = ?) AS construction_runs,
               (SELECT count(*) FROM agent_revisions WHERE tenant_id = ? AND agent_id = ?) AS revisions`,
          [
            tenantId,
            agentId,
            tenantId,
            agentId,
            tenantId,
            agentId,
            tenantId,
            agentId,
            tenantId,
            agentId
          ]
        )) ?? {};
      const unrevoked = Number(
        (
          await one(
            tx,
            `SELECT count(*) AS unrevoked FROM agent_releases r
             WHERE r.tenant_id = ? AND r.agent_id = ?
               AND NOT EXISTS (SELECT 1 FROM agent_release_revocations v
                               WHERE v.tenant_id = r.tenant_id AND v.release_id = r.id)`,
            [tenantId, agentId]
          )
        )?.['unrevoked'] ?? 0
      );
      // Ordinary sessions opened to review this draft lose their target first.
      await tx.query(
        `UPDATE sessions SET authoring_agent_id = NULL, authoring_draft_version = NULL
         WHERE authoring_agent_id = ? AND tenant_id = ?`,
        [agentId, tenantId]
      );
      // Uninstall before the installation row disappears (legacy tombstone semantics).
      const uninstalled = await tx.query(
        `UPDATE agent_installations
         SET status = 'uninstalled', version = version + 1, updated_at = ?, uninstalled_at = ?
         WHERE tenant_id = ? AND agent_id = ? AND status = 'installed'`,
        [deletedAt, deletedAt, tenantId, agentId]
      );
      const runIds = 'SELECT id FROM agent_construction_runs WHERE tenant_id = ? AND agent_id = ?';
      const installationIds =
        'SELECT id FROM agent_installations WHERE tenant_id = ? AND agent_id = ?';
      const deletes: [string, EngineValue[]][] = [
        [
          `DELETE FROM agent_installation_configurations WHERE tenant_id = ? AND installation_id IN (${installationIds})`,
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_evidence WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]],
        [
          'DELETE FROM plugin_resolutions WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_candidate_configuration_resolutions WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_release_revocations WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_installations WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_releases WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]],
        [
          'DELETE FROM agent_admission_decisions WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_candidate_artifacts WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_artifacts WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_candidate_sources WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_artifact_revisions WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          `DELETE FROM agent_construction_step_evidence WHERE tenant_id = ? AND run_id IN (${runIds})`,
          [tenantId, agentId]
        ],
        [
          `DELETE FROM agent_construction_resolution_items WHERE tenant_id = ? AND run_id IN (${runIds})`,
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_outputs WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_inputs WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_construction_runs WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_source_snapshots WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_authoring_snapshots WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        ['DELETE FROM agent_candidates WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]],
        ['DELETE FROM agent_revisions WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]],
        ['DELETE FROM agent_drafts WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]],
        [
          'DELETE FROM agent_editor_documents WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        [
          'DELETE FROM agent_creation_evidence WHERE tenant_id = ? AND agent_id = ?',
          [tenantId, agentId]
        ],
        ['DELETE FROM agents WHERE tenant_id = ? AND id = ?', [tenantId, agentId]]
      ];
      for (const [sql, params] of deletes) await tx.query(sql, params);
      await this.advance(tx, tenantId);
      return {
        ...deletionCounts(counts),
        revokedReleases: unrevoked,
        uninstalledInstallations: uninstalled.changes ?? 0
      };
    });
  }

  private async readDraft(db: Query, tenantId: string, agentId: string) {
    const row = await one(
      db,
      `SELECT ${draftColumns} FROM agent_drafts WHERE tenant_id = ? AND agent_id = ?`,
      [tenantId, agentId]
    );
    return row ? { row, draft: agentRows.draft(row) } : null;
  }

  /** Returns the draft in its current text form, upgrading the stored row first when needed. */
  async getDraft(tenantId: string, agentId: string): Promise<AgentDraftRecord | null> {
    for (let attempt = 1; ; attempt++) {
      const found = await this.readDraft(this.engine, tenantId, agentId);
      if (!found) return null;
      const { row, draft } = found;
      const migrated = migrateDraftText('agent', draft.spec);
      if (!migrated) return draft;
      const next = preserveDraftSource(draft, {
        ...draft,
        spec: migrated.spec as AgentSpec,
        digest: migrated.digest,
        version: draft.version + 1
      });
      try {
        // The version CAS keeps a concurrent save from being overwritten by the upgrade.
        await this.engine.transaction([
          draftTextBackup('agent', draft.id, { ...row, spec: draft.spec }),
          {
            sql: `UPDATE agent_drafts SET spec = ?, digest = ?, version = ?, source_evidence = ?
                  WHERE id = ? AND version = ? RETURNING id`,
            params: [
              JSON.stringify(next.spec),
              next.digest,
              next.version,
              next.sourceEvidence ? JSON.stringify(next.sourceEvidence) : null,
              draft.id,
              draft.version
            ],
            expectRows: 1
          },
          ...this.bump(tenantId)
        ]);
        return next;
      } catch (error) {
        if (!expectationFailed(error) || attempt === 3) throw error;
      }
    }
  }

  async saveDraft(
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: DraftConstructionSource
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      await this.writeDraft(tx, draft, expectedVersion, source);
      await this.advance(tx, draft.tenantId);
    });
  }

  private async writeDraft(
    tx: StorageTransaction,
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: DraftConstructionSource
  ): Promise<void> {
    const found = await this.readDraft(tx, draft.tenantId, draft.agentId);
    if (!found) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    const current = found.draft;
    if (current.version !== expectedVersion)
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected draft version ${expectedVersion}, current is ${current.version}`
      );
    let construction: Parameters<typeof preserveDraftSource>[2];
    if (source) {
      const constructionRun =
        (await guarded(
          tx,
          'SELECT id FROM agent_construction_runs WHERE tenant_id = ? AND id = ?',
          [draft.tenantId, source.runId]
        )) && (await this.readRun(tx, draft.tenantId, source.runId));
      const input =
        (await guarded(
          tx,
          'SELECT id FROM agent_construction_inputs WHERE tenant_id = ? AND run_id = ?',
          [draft.tenantId, source.runId]
        )) && (await this.readInput(tx, draft.tenantId, source.runId));
      if (!constructionRun || !input)
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Construction source is missing'
        );
      construction = { reference: source, run: constructionRun, input };
    }
    const stored = preserveDraftSource(current, draft, construction);
    const { changes } = await tx.query(
      `UPDATE agent_drafts SET spec = ?, digest = ?, version = ?, updated_by = ?, updated_at = ?,
         source_evidence = ?
       WHERE tenant_id = ? AND agent_id = ? AND version = ?`,
      [
        JSON.stringify(draft.spec),
        draft.digest,
        draft.version,
        draft.updatedBy,
        iso(draft.updatedAt),
        stored.sourceEvidence ? JSON.stringify(stored.sourceEvidence) : null,
        draft.tenantId,
        draft.agentId,
        expectedVersion
      ]
    );
    if (changes !== 1)
      throw new AgentPlatformError(
        'agent_version_conflict',
        `expected draft version ${expectedVersion}`
      );
  }

  async saveDraftWithAgent(
    draft: AgentDraftRecord,
    expectedDraftVersion: number,
    agent: AgentRecord,
    expectedAgentVersion: number
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      await this.writeDraft(tx, draft, expectedDraftVersion);
      const { changes } = await tx.query(
        `UPDATE agents SET bound_workflow_id = ?, avatar_ref = ?, a2a_disabled = ?, version = ?,
           updated_by = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
        [
          agent.boundWorkflowId,
          agent.avatarRef,
          agent.a2aDisabled ? 1 : 0,
          agent.version,
          agent.updatedBy,
          iso(agent.updatedAt),
          agent.tenantId,
          agent.id,
          expectedAgentVersion
        ]
      );
      if (changes !== 1) {
        const current = await one(tx, 'SELECT version FROM agents WHERE tenant_id = ? AND id = ?', [
          agent.tenantId,
          agent.id
        ]);
        throw current
          ? new AgentPlatformError(
              'agent_version_conflict',
              `expected agent version ${expectedAgentVersion}, current is ${Number(current['version'])}`
            )
          : new AgentPlatformError('agent_not_found', 'agent not found');
      }
      await this.advance(tx, agent.tenantId);
    });
  }

  async getEditorDocument(
    tenantId: string,
    agentId: string
  ): Promise<DraftEditorDocumentRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${editorColumns} FROM agent_editor_documents WHERE tenant_id = ? AND agent_id = ?`,
      [tenantId, agentId]
    );
    return row ? agentRows.editor(row) : null;
  }

  async saveEditorDocument(
    document: DraftEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const { changes } = await this.engine.query(
      `UPDATE agent_editor_documents SET document = ?, view_digest = ?, view_version = ?,
         updated_by = ?, updated_at = ?
       WHERE tenant_id = ? AND agent_id = ? AND view_version = ?`,
      [
        JSON.stringify(document.document),
        document.viewDigest,
        document.viewVersion,
        document.updatedBy,
        iso(document.updatedAt),
        document.tenantId,
        document.agentId,
        expectedViewVersion
      ]
    );
    if (changes === 1) return;
    const current = await this.getEditorDocument(document.tenantId, document.agentId);
    if (!current)
      throw new AgentPlatformError('agent_editor_document_not_found', 'editor document not found');
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected view version ${expectedViewVersion}, current is ${current.viewVersion}`
    );
  }

  async insertRevision(revision: AgentRevisionRecord): Promise<void> {
    await this.engine.transaction([
      agentRowInserts.revision(revision),
      ...this.bump(revision.tenantId)
    ]);
  }

  async getRevision(tenantId: string, id: string): Promise<AgentRevisionRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${revisionColumns} FROM agent_revisions WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.revision(row) : null;
  }

  async listRevisions(
    tenantId: string,
    agentId: string,
    options: { limit?: number } = {}
  ): Promise<AgentRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const { rows } = await this.engine.query(
      `SELECT ${revisionColumns} FROM agent_revisions WHERE tenant_id = ? AND agent_id = ?
       ORDER BY created_at DESC LIMIT ?`,
      [tenantId, agentId, limit]
    );
    return rows.map(agentRows.revision);
  }

  async commitNativeBuild(command: NativeBuildCommand): Promise<NativeBuildResult> {
    return this.engine.transact(async (tx) => {
      const { candidate, artifact, replayed } = await this.writeNativeBuild(tx, command);
      await this.advance(tx, command.tenantId);
      return { candidate, artifact, replayed };
    });
  }

  private async writeNativeBuild(
    tx: StorageTransaction,
    command: NativeBuildCommand
  ): Promise<NativeBuildResult & { draft: AgentDraftRecord }> {
    await tx.lock(nativeBuildLock(command.tenantId, command.agentId));
    const found =
      (await guarded(tx, 'SELECT id FROM agent_drafts WHERE tenant_id = ? AND agent_id = ?', [
        command.tenantId,
        command.agentId
      ])) && (await this.readDraft(tx, command.tenantId, command.agentId));
    if (!found) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    const built = compileNativeBuild(found.draft, command);
    const { revision: artifact } = await this.writeArtifactRevision(tx, built.artifact);
    const row = await one(
      tx,
      `SELECT ${candidateColumns} FROM agent_candidates
       WHERE tenant_id = ? AND agent_id = ? AND candidate_digest = ?`,
      [command.tenantId, command.agentId, built.candidate.candidateDigest]
    );
    const candidate = row ? agentRows.candidate(row) : built.candidate;
    verifyNativeCandidate(candidate, artifact);
    if (!row) await this.writeCandidate(tx, candidate);
    await run(
      tx,
      returning(
        agentRowInserts.candidateArtifact({
          tenantId: command.tenantId,
          candidateId: candidate.id,
          agentId: command.agentId,
          artifactRevisionId: artifact.id,
          artifactRevisionDigest: artifact.revisionDigest,
          createdAt: command.now
        }),
        'tenant_id, candidate_id',
        'candidate_id'
      )
    );
    const binding = await one(
      tx,
      `SELECT artifact_revision_id, artifact_revision_digest FROM agent_candidate_artifacts
       WHERE tenant_id = ? AND candidate_id = ?`,
      [command.tenantId, candidate.id]
    );
    if (
      binding?.['artifact_revision_id'] !== artifact.id ||
      binding?.['artifact_revision_digest'] !== artifact.revisionDigest
    )
      throw new AgentPlatformError(
        'native_artifact_invalid',
        'candidate artifact binding conflicts'
      );
    return { candidate, artifact, replayed: row !== null, draft: found.draft };
  }

  async commitNativeConstruction(
    command: NativeConstructionCommand
  ): Promise<NativeConstructionResult> {
    return this.engine.transact(async (tx) => {
      await tx.lock(nativeConstructionLock(command.tenantId, command.idempotencyKey));
      const prior = await one(
        tx,
        `SELECT ${runColumns} FROM agent_construction_runs
         WHERE tenant_id = ? AND idempotency_key = ?`,
        [command.tenantId, command.idempotencyKey]
      );
      if (prior) return replayNativeConstruction(agentRows.constructionRun(prior), command);
      const built = await this.writeNativeBuild(tx, command);
      const records = nativeConstructionRecords(built.draft, built, command);
      const { snapshot } = await this.writeSourceSnapshot(tx, records.snapshot);
      const constructed = { ...records.run, sourceSnapshotId: snapshot.id };
      // Other source kinds share the idempotency key without this native-only lock.
      const inserted = await run(
        tx,
        returning(agentRowInserts.constructionRun(constructed), 'tenant_id, idempotency_key', 'id')
      );
      if (!inserted.rows.length)
        throw new AgentPlatformError(
          'construction_idempotency_conflict',
          'construction request conflicts with an existing record'
        );
      await run(tx, agentRowInserts.constructionInput(records.input));
      await run(
        tx,
        agentRowInserts.candidateSource({
          tenantId: command.tenantId,
          agentId: command.agentId,
          runId: constructed.id,
          candidateId: built.candidate.id,
          sourceSnapshotId: snapshot.id,
          createdAt: command.now
        })
      );
      await run(
        tx,
        agentRowInserts.constructionArtifact({
          tenantId: command.tenantId,
          agentId: command.agentId,
          runId: constructed.id,
          buildRequestDigest: built.artifact.buildRequestDigest,
          artifactRevisionId: built.artifact.id,
          artifactRevisionDigest: built.artifact.revisionDigest,
          createdAt: command.now
        })
      );
      await run(tx, agentRowInserts.constructionStep(records.step));
      await this.advance(tx, command.tenantId);
      return { run: constructed, replayed: false };
    });
  }

  async insertCandidate(
    candidate: AgentCandidateRecord,
    expectedDraftVersion?: number
  ): Promise<void> {
    if (expectedDraftVersion === undefined) {
      if (candidate.sourceEvidence !== undefined)
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Candidate source requires a draft commit'
        );
      candidateWithValidatedSource(candidate);
      await this.engine.transaction([
        agentRowInserts.candidate(candidate),
        ...this.bump(candidate.tenantId)
      ]);
      return;
    }
    await this.engine.transact(async (tx) => {
      const found =
        (await guarded(
          tx,
          'SELECT id FROM agent_drafts WHERE tenant_id = ? AND agent_id = ? AND version = ?',
          [candidate.tenantId, candidate.agentId, expectedDraftVersion]
        )) && (await this.readDraft(tx, candidate.tenantId, candidate.agentId));
      if (!found || found.draft.version !== expectedDraftVersion)
        throw new AgentPlatformError('agent_version_conflict', 'Candidate source draft changed');
      validateCandidateSourceCommit(candidate, found.draft);
      await this.writeCandidate(tx, candidate);
      await this.advance(tx, candidate.tenantId);
    });
  }

  private async writeCandidate(tx: Query, candidate: AgentCandidateRecord): Promise<void> {
    candidateWithValidatedSource(candidate);
    await run(tx, agentRowInserts.candidate(candidate));
  }

  private async readCandidate(db: Query, tenantId: string, id: string) {
    const row = await one(
      db,
      `SELECT ${candidateColumns} FROM agent_candidates WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.candidate(row) : null;
  }

  async getCandidate(tenantId: string, id: string): Promise<AgentCandidateRecord | null> {
    return this.readCandidate(this.engine, tenantId, id);
  }

  async findCandidateByDigest(
    tenantId: string,
    agentId: string,
    candidateDigest: string
  ): Promise<AgentCandidateRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${candidateColumns} FROM agent_candidates
       WHERE tenant_id = ? AND agent_id = ? AND candidate_digest = ?`,
      [tenantId, agentId, candidateDigest]
    );
    return row ? agentRows.candidate(row) : null;
  }

  async listCandidates(tenantId: string, agentId: string): Promise<AgentCandidateRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${candidateColumns} FROM agent_candidates WHERE tenant_id = ? AND agent_id = ?
       ORDER BY created_at DESC`,
      [tenantId, agentId]
    );
    return rows.map(agentRows.candidate);
  }

  /**
   * The lock orders the decisions of one candidate among these writers; the
   * guard also waits out earlier processes, which held the candidate row
   * FOR UPDATE instead.
   */
  private async holdCandidateDecisions(
    tx: StorageTransaction,
    tenantId: string,
    candidateId: string
  ): Promise<boolean> {
    await tx.lock(candidateDecisionLock(tenantId, candidateId));
    return guarded(tx, 'SELECT id FROM agent_candidates WHERE tenant_id = ? AND id = ?', [
      tenantId,
      candidateId
    ]);
  }

  async commitAdmissionDecision(
    input: AdmissionDecisionRecord,
    revisionId: string
  ): Promise<AdmissionCommit> {
    return this.engine.transact(async (tx) => {
      const candidate =
        (await this.holdCandidateDecisions(tx, input.tenantId, input.candidateId)) &&
        (await this.readCandidate(tx, input.tenantId, input.candidateId));
      if (!candidate)
        throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
      const prior = await tx.query(
        `SELECT ${decisionColumns} FROM agent_admission_decisions
         WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at ASC`,
        [input.tenantId, input.candidateId]
      );
      const prepared = prepareAdmissionCommit(
        candidate,
        input,
        prior.rows.map(agentRows.decision),
        revisionId
      );
      const { decision } = prepared;
      if (prepared.insertDecision) await run(tx, agentRowInserts.decision(decision));
      let revision = prepared.revision;
      if (revision) {
        const existing = await one(
          tx,
          `SELECT ${revisionColumns} FROM agent_revisions WHERE tenant_id = ? AND decision_id = ?`,
          [input.tenantId, decision.id]
        );
        if (existing) revision = existingAdmissionRevision(revision, agentRows.revision(existing));
        else await run(tx, agentRowInserts.revision(revision));
      }
      await this.advance(tx, input.tenantId);
      return { decision, revision };
    });
  }

  async insertDecision(decision: AdmissionDecisionRecord): Promise<void> {
    await this.engine.transact(async (tx) => {
      await this.holdCandidateDecisions(tx, decision.tenantId, decision.candidateId);
      await run(tx, agentRowInserts.decision(decision));
      await this.advance(tx, decision.tenantId);
    });
  }

  async getDecision(tenantId: string, id: string): Promise<AdmissionDecisionRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${decisionColumns} FROM agent_admission_decisions WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.decision(row) : null;
  }

  async listDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<AdmissionDecisionRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${decisionColumns} FROM agent_admission_decisions
       WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at ASC`,
      [tenantId, candidateId]
    );
    return rows.map(agentRows.decision);
  }

  async insertRelease(release: AgentReleaseRecord): Promise<AgentReleaseRecord | null> {
    const [inserted] = await this.engine.transaction([
      returning(
        agentRowInserts.release(release),
        'tenant_id, agent_id, revision_id, channel, audience',
        releaseColumns
      ),
      ...this.bump(release.tenantId)
    ]);
    const row = inserted?.rows[0];
    return row ? agentRows.release(row) : null;
  }

  async getRelease(tenantId: string, id: string): Promise<AgentReleaseRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${releaseColumns} FROM agent_releases WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.release(row) : null;
  }

  async listReleases(tenantId: string, agentId: string): Promise<AgentReleaseRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${releaseColumns} FROM agent_releases WHERE tenant_id = ? AND agent_id = ?
       ORDER BY created_at DESC`,
      [tenantId, agentId]
    );
    return rows.map(agentRows.release);
  }

  async insertRevocation(
    revocation: AgentReleaseRevocationRecord
  ): Promise<AgentReleaseRevocationRecord | null> {
    const [inserted] = await this.engine.transaction([
      returning(agentRowInserts.revocation(revocation), 'release_id', revocationColumns),
      ...this.bump(revocation.tenantId)
    ]);
    const row = inserted?.rows[0];
    return row ? agentRows.revocation(row) : null;
  }

  async getRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<AgentReleaseRevocationRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${revocationColumns} FROM agent_release_revocations
       WHERE tenant_id = ? AND release_id = ?`,
      [tenantId, releaseId]
    );
    return row ? agentRows.revocation(row) : null;
  }

  async saveInstallation(
    installation: AgentInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    if (expectedVersion === null) {
      await run(this.engine, agentRowInserts.installation(installation));
      return;
    }
    const { changes } = await this.engine.query(
      `UPDATE agent_installations SET release_id = ?, status = ?, version = ?,
         installed_by = ?, updated_at = ?, uninstalled_at = ?
       WHERE tenant_id = ? AND agent_id = ? AND version = ?`,
      [
        installation.releaseId,
        installation.status,
        installation.version,
        installation.installedBy,
        iso(installation.updatedAt),
        installation.uninstalledAt ? iso(installation.uninstalledAt) : null,
        installation.tenantId,
        installation.agentId,
        expectedVersion
      ]
    );
    if (changes === 1) return;
    const current = await this.getInstallation(installation.tenantId, installation.agentId);
    if (!current)
      throw new AgentPlatformError('agent_installation_not_found', 'installation not found');
    throw new AgentPlatformError(
      'agent_version_conflict',
      `expected installation version ${expectedVersion}, current is ${current.version}`
    );
  }

  async getInstallation(
    tenantId: string,
    agentId: string
  ): Promise<AgentInstallationRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${installationColumns} FROM agent_installations WHERE tenant_id = ? AND agent_id = ?`,
      [tenantId, agentId]
    );
    return row ? agentRows.installation(row) : null;
  }

  async getInstallationById(
    tenantId: string,
    installationId: string
  ): Promise<AgentInstallationRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${installationColumns} FROM agent_installations WHERE tenant_id = ? AND id = ?`,
      [tenantId, installationId]
    );
    return row ? agentRows.installation(row) : null;
  }

  async listInstallations(tenantId: string): Promise<AgentInstallationRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${installationColumns} FROM agent_installations WHERE tenant_id = ?
       ORDER BY updated_at DESC`,
      [tenantId]
    );
    return rows.map(agentRows.installation);
  }

  async saveAgent(agent: AgentRecord, expectedVersion: number): Promise<void> {
    await this.engine.transact(async (tx) => {
      const { changes } = await tx.query(
        `UPDATE agents SET name = ?, bound_workflow_id = ?, avatar_ref = ?, a2a_disabled = ?,
           version = ?, updated_by = ?, updated_at = ?, i18n = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
        [
          JSON.stringify(agent.name),
          agent.boundWorkflowId,
          agent.avatarRef,
          agent.a2aDisabled ? 1 : 0,
          agent.version,
          agent.updatedBy,
          iso(agent.updatedAt),
          JSON.stringify(agent.i18n ?? defaultI18n),
          agent.tenantId,
          agent.id,
          expectedVersion
        ]
      );
      if (changes !== 1) {
        const current = await one(tx, 'SELECT version FROM agents WHERE tenant_id = ? AND id = ?', [
          agent.tenantId,
          agent.id
        ]);
        if (!current) throw new AgentPlatformError('agent_not_found', 'agent not found');
        throw new AgentPlatformError(
          'agent_version_conflict',
          `expected agent version ${expectedVersion}, current is ${Number(current['version'])}`
        );
      }
      await this.advance(tx, agent.tenantId);
    });
  }

  async insertConstructionRun(constructionRun: ConstructionRun): Promise<void> {
    await this.engine.transaction([
      agentRowInserts.constructionRun(constructionRun),
      ...this.bump(constructionRun.tenantId)
    ]);
  }

  private async readRun(db: Query, tenantId: string, id: string) {
    const row = await one(
      db,
      `SELECT ${runColumns} FROM agent_construction_runs WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return row ? agentRows.constructionRun(row) : null;
  }

  async getConstructionRun(tenantId: string, id: string): Promise<ConstructionRun | null> {
    return this.readRun(this.engine, tenantId, id);
  }

  async findConstructionRunByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<ConstructionRun | null> {
    const row = await one(
      this.engine,
      `SELECT ${runColumns} FROM agent_construction_runs WHERE tenant_id = ? AND idempotency_key = ?`,
      [tenantId, key]
    );
    return row ? agentRows.constructionRun(row) : null;
  }

  async listConstructionRuns(
    tenantId: string,
    agentId: string,
    options: { sourceKind?: SourceKind; limit?: number } = {}
  ): Promise<ConstructionRunSummary[]> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const sourceKind = options.sourceKind ?? null;
    const { rows } = await this.engine.query(
      `SELECT ${selected(agentConstructionRunsTable, 'r')}, i.source_kind AS input_source_kind
       FROM agent_construction_runs r
       LEFT JOIN agent_construction_inputs i ON i.tenant_id = r.tenant_id AND i.run_id = r.id
       WHERE r.tenant_id = ? AND r.agent_id = ?
         AND (CAST(? AS TEXT) IS NULL OR i.source_kind = ?)
       ORDER BY r.created_at DESC LIMIT ?`,
      [tenantId, agentId, sourceKind, sourceKind, limit]
    );
    return rows.map((row) => ({
      run: agentRows.constructionRun(row),
      sourceKind: (row['input_source_kind'] ?? 'native') as SourceKind
    }));
  }

  /** Applies one fenced run transition; with no row the run is absent or the fence is stale. */
  private async transition(
    tenantId: string,
    statement: EngineStatement,
    missing: (tx: StorageTransaction) => Promise<never>
  ): Promise<ConstructionRun> {
    return this.engine.transact(async (tx) => {
      const row = (await run(tx, statement)).rows[0];
      if (!row) return missing(tx);
      await this.advance(tx, tenantId);
      return agentRows.constructionRun(row);
    });
  }

  async beginConstructionRun(tenantId: string, runId: string, now: Date): Promise<ConstructionRun> {
    return this.transition(
      tenantId,
      {
        sql: `UPDATE agent_construction_runs
              SET attempt_count = attempt_count + 1, fence_token = fence_token + 1,
                  version = version + 1, updated_at = ?
              WHERE tenant_id = ? AND id = ?
                AND status NOT IN ('succeeded', 'needs_resolution', 'blocked', 'cancelled', 'failed_permanent')
              RETURNING ${runColumns}`,
        params: [iso(now), tenantId, runId]
      },
      async (tx) => {
        if (!(await this.readRun(tx, tenantId, runId)))
          throw new AgentPlatformError('construction_not_found', 'construction run not found');
        throw new AgentPlatformError(
          'construction_execution_conflict',
          'construction status cannot be executed'
        );
      }
    );
  }

  async advanceConstructionRun(command: AdvanceConstructionCommand): Promise<ConstructionRun> {
    if (!validConstructionTransition(command.fromStatus, command.toStatus))
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction transition is invalid'
      );
    return this.transition(
      command.tenantId,
      {
        sql: `UPDATE agent_construction_runs
              SET status = ?, candidate_id = COALESCE(?, candidate_id),
                  version = version + 1, updated_at = ?
              WHERE tenant_id = ? AND id = ? AND fence_token = ? AND status = ?
              RETURNING ${runColumns}`,
        params: [
          command.toStatus,
          command.candidateId ?? null,
          iso(command.now),
          command.tenantId,
          command.runId,
          command.fenceToken,
          command.fromStatus
        ]
      },
      () =>
        Promise.reject(
          new AgentPlatformError(
            'construction_execution_conflict',
            'construction advance precondition failed'
          )
        )
    );
  }

  async completeConstructionRun(command: CompleteConstructionCommand): Promise<ConstructionRun> {
    if (!isTerminalConstructionStatus(command.status))
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction completion status is not terminal'
      );
    return this.transition(
      command.tenantId,
      {
        sql: `UPDATE agent_construction_runs
              SET status = ?, last_error_code = COALESCE(?, last_error_code),
                  candidate_id = COALESCE(?, candidate_id),
                  source_snapshot_id = COALESCE(?, source_snapshot_id),
                  version = version + 1, updated_at = ?
              WHERE tenant_id = ? AND id = ? AND fence_token = ?
              RETURNING ${runColumns}`,
        params: [
          command.status,
          command.errorCode ?? null,
          command.candidateId ?? null,
          command.sourceSnapshotId ?? null,
          iso(command.now),
          command.tenantId,
          command.runId,
          command.fenceToken
        ]
      },
      () =>
        Promise.reject(
          new AgentPlatformError(
            'construction_execution_conflict',
            'construction completion precondition failed'
          )
        )
    );
  }

  async releaseConstructionForRetry(command: RetryConstructionCommand): Promise<ConstructionRun> {
    return this.transition(
      command.tenantId,
      {
        sql: `UPDATE agent_construction_runs
              SET next_attempt_at = ?, last_error_code = ?, version = version + 1, updated_at = ?
              WHERE tenant_id = ? AND id = ? AND fence_token = ?
              RETURNING ${runColumns}`,
        params: [
          iso(new Date(command.now.getTime() + command.retryDelayMs)),
          command.errorCode,
          iso(command.now),
          command.tenantId,
          command.runId,
          command.fenceToken
        ]
      },
      () =>
        Promise.reject(
          new AgentPlatformError(
            'construction_execution_conflict',
            'construction retry release precondition failed'
          )
        )
    );
  }

  async insertConstructionInput(input: ConstructionInput): Promise<void> {
    await this.engine.transaction([
      agentRowInserts.constructionInput(input),
      ...this.bump(input.tenantId)
    ]);
  }

  private async readInput(db: Query, tenantId: string, runId: string) {
    const row = await one(
      db,
      `SELECT ${inputColumns} FROM agent_construction_inputs WHERE tenant_id = ? AND run_id = ?`,
      [tenantId, runId]
    );
    return row ? agentRows.constructionInput(row) : null;
  }

  async getConstructionInput(tenantId: string, runId: string): Promise<ConstructionInput | null> {
    return this.readInput(this.engine, tenantId, runId);
  }

  async persistConstructionConversion(
    persistence: ConstructionConversionPersistence
  ): Promise<void> {
    await this.engine.transaction(agentRowInserts.constructionConversion(persistence));
  }

  async getConstructionConversion(
    tenantId: string,
    runId: string
  ): Promise<ConstructionConversionPersistence | null> {
    const output = await one(
      this.engine,
      `SELECT ${outputColumns} FROM agent_construction_outputs WHERE tenant_id = ? AND run_id = ?`,
      [tenantId, runId]
    );
    if (!output) return null;
    const items = await this.engine.query(
      `SELECT ${itemColumns} FROM agent_construction_resolution_items
       WHERE tenant_id = ? AND run_id = ?
       ORDER BY code, path, source_element_id, message`,
      [tenantId, runId]
    );
    return {
      output: agentRows.constructionOutput(output),
      resolutionItems: items.rows.map(agentRows.resolutionItem)
    };
  }

  async appendConstructionStep(step: ConstructionStepEvidence): Promise<void> {
    await run(this.engine, agentRowInserts.constructionStep(step));
  }

  async listConstructionSteps(
    tenantId: string,
    runId: string
  ): Promise<ConstructionStepEvidence[]> {
    const { rows } = await this.engine.query(
      `SELECT ${stepColumns} FROM agent_construction_step_evidence
       WHERE tenant_id = ? AND run_id = ? ORDER BY occurred_at, id`,
      [tenantId, runId]
    );
    return rows.map(agentRows.constructionStep);
  }

  async createOrGetSourceSnapshot(
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }> {
    return this.writeSourceSnapshot(this.engine, snapshot);
  }

  private async writeSourceSnapshot(
    db: Query,
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }> {
    const inserted = (
      await run(
        db,
        returning(
          agentRowInserts.sourceSnapshot(snapshot),
          'tenant_id, agent_id, provenance_digest, content_digest',
          snapshotColumns
        )
      )
    ).rows[0];
    if (inserted) return { snapshot: agentRows.sourceSnapshot(inserted), created: true };
    const row = await one(
      db,
      `SELECT ${snapshotColumns} FROM agent_source_snapshots
       WHERE tenant_id = ? AND agent_id = ? AND provenance_digest = ? AND content_digest = ?`,
      [snapshot.tenantId, snapshot.agentId, snapshot.provenanceDigest, snapshot.contentDigest]
    );
    if (!row)
      throw new AgentPlatformError('construction_invalid', 'source snapshot replay lookup failed');
    return { snapshot: agentRows.sourceSnapshot(row), created: false };
  }

  async insertCandidateSourceBinding(binding: CandidateSourceBinding): Promise<void> {
    await run(this.engine, agentRowInserts.candidateSource(binding));
  }

  async getCandidateSourceBindingByRun(
    tenantId: string,
    runId: string
  ): Promise<CandidateSourceBinding | null> {
    const row = await one(
      this.engine,
      `SELECT tenant_id, run_id, agent_id, candidate_id, source_snapshot_id, created_at
       FROM agent_candidate_sources WHERE tenant_id = ? AND run_id = ?`,
      [tenantId, runId]
    );
    return row ? agentRows.candidateSource(row) : null;
  }

  async createOrGetArtifactRevision(
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }> {
    return this.engine.transact(async (tx) => {
      const result = await this.writeArtifactRevision(tx, revision);
      if (result.created) await this.advance(tx, revision.tenantId);
      return result;
    });
  }

  private async writeArtifactRevision(
    db: Query,
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }> {
    const inserted = (
      await run(
        db,
        returning(
          agentRowInserts.artifactRevision(revision),
          'tenant_id, revision_digest',
          artifactColumns
        )
      )
    ).rows[0];
    if (inserted) return { revision: agentRows.artifactRevision(inserted), created: true };
    const row = await one(
      db,
      `SELECT ${artifactColumns} FROM agent_artifact_revisions
       WHERE tenant_id = ? AND revision_digest = ?`,
      [revision.tenantId, revision.revisionDigest]
    );
    if (!row)
      throw new AgentPlatformError(
        'construction_invalid',
        'artifact revision replay lookup failed'
      );
    return { revision: agentRows.artifactRevision(row), created: false };
  }

  async insertConstructionArtifactBinding(binding: ConstructionArtifactBinding): Promise<void> {
    await run(this.engine, agentRowInserts.constructionArtifact(binding));
  }

  async getArtifactRevisionForConstruction(
    tenantId: string,
    runId: string
  ): Promise<ArtifactRevision | null> {
    const row = await one(
      this.engine,
      `SELECT ${selected(agentArtifactRevisionsTable, 'ar')}
       FROM agent_construction_artifacts ca
       JOIN agent_artifact_revisions ar
         ON ar.tenant_id = ca.tenant_id AND ar.id = ca.artifact_revision_id
       WHERE ca.tenant_id = ? AND ca.run_id = ?`,
      [tenantId, runId]
    );
    return row ? agentRows.artifactRevision(row) : null;
  }

  async insertCandidateArtifactBinding(binding: CandidateArtifactBinding): Promise<void> {
    await this.engine.transaction([
      agentRowInserts.candidateArtifact(binding),
      ...this.bump(binding.tenantId)
    ]);
  }

  async createOrGetCandidateConfigurationResolution(
    resolution: CandidateConfigurationResolutionRecord
  ): Promise<{ resolution: CandidateConfigurationResolutionRecord; created: boolean }> {
    return this.engine.transact(async (tx) => {
      const inserted = (
        await run(
          tx,
          returning(
            agentRowInserts.candidateConfiguration(resolution),
            'tenant_id, candidate_id',
            configurationColumns
          )
        )
      ).rows[0];
      if (inserted) {
        await this.advance(tx, resolution.tenantId);
        return { resolution: agentRows.candidateConfiguration(inserted), created: true };
      }
      const row = await one(
        tx,
        `SELECT ${configurationColumns} FROM agent_candidate_configuration_resolutions
         WHERE tenant_id = ? AND candidate_id = ?`,
        [resolution.tenantId, resolution.candidateId]
      );
      if (!row)
        throw new AgentPlatformError(
          'candidate_configuration_invalid',
          'candidate configuration replay lookup failed'
        );
      return { resolution: agentRows.candidateConfiguration(row), created: false };
    });
  }

  async getCandidateConfigurationResolution(
    tenantId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${configurationColumns} FROM agent_candidate_configuration_resolutions
       WHERE tenant_id = ? AND candidate_id = ?`,
      [tenantId, candidateId]
    );
    return row ? agentRows.candidateConfiguration(row) : null;
  }

  async getCandidateArtifactRevision(
    tenantId: string,
    candidateId: string
  ): Promise<ArtifactRevision | null> {
    const row = await one(
      this.engine,
      `SELECT ${selected(agentArtifactRevisionsTable, 'revision')}
       FROM agent_artifact_revisions revision
       JOIN agent_candidate_artifacts binding
         ON binding.tenant_id = revision.tenant_id AND binding.artifact_revision_id = revision.id
       WHERE binding.tenant_id = ? AND binding.candidate_id = ?`,
      [tenantId, candidateId]
    );
    return row ? agentRows.artifactRevision(row) : null;
  }

  async createOrGetEvidence(
    evidence: ValidationEvidenceRecord
  ): Promise<{ evidence: ValidationEvidenceRecord; created: boolean }> {
    return this.engine.transact(async (tx) => {
      const inserted = (
        await run(
          tx,
          returning(
            agentRowInserts.evidence(evidence),
            'tenant_id, candidate_id, evidence_digest',
            evidenceColumns
          )
        )
      ).rows[0];
      if (inserted) {
        await this.advance(tx, evidence.tenantId);
        return { evidence: agentRows.evidence(inserted), created: true };
      }
      const row = await one(
        tx,
        `SELECT ${evidenceColumns} FROM agent_evidence
         WHERE tenant_id = ? AND candidate_id = ? AND evidence_digest = ?`,
        [evidence.tenantId, evidence.candidateId, evidence.evidenceDigest]
      );
      if (!row)
        throw new AgentPlatformError(
          'validation_evidence_invalid',
          'validation evidence replay lookup failed'
        );
      return { evidence: agentRows.evidence(row), created: false };
    });
  }

  async findEvidenceByDigest(
    tenantId: string,
    candidateId: string,
    evidenceDigest: string
  ): Promise<ValidationEvidenceRecord | null> {
    const row = await one(
      this.engine,
      `SELECT ${evidenceColumns} FROM agent_evidence
       WHERE tenant_id = ? AND candidate_id = ? AND evidence_digest = ?`,
      [tenantId, candidateId, evidenceDigest]
    );
    return row ? agentRows.evidence(row) : null;
  }

  async listEvidenceForEvaluation(
    tenantId: string,
    candidateId: string,
    environmentFingerprint: string
  ): Promise<ValidationEvidenceRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${evidenceColumns} FROM agent_evidence
       WHERE tenant_id = ? AND candidate_id = ? AND environment_fingerprint = ?
       ORDER BY suite, id LIMIT 65`,
      [tenantId, candidateId, environmentFingerprint]
    );
    return rows.map(agentRows.evidence);
  }

  async listEvidence(
    tenantId: string,
    agentId: string,
    candidateId: string
  ): Promise<ValidationEvidenceRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${evidenceColumns} FROM agent_evidence
       WHERE tenant_id = ? AND agent_id = ? AND candidate_id = ?
       ORDER BY created_at, id`,
      [tenantId, agentId, candidateId]
    );
    return rows.map(agentRows.evidence);
  }
}
