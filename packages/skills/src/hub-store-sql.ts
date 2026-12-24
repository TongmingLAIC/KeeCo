import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type {
  HubAcquisitionRecord,
  HubAcquisitionStatus,
  HubInspectionFinding,
  HubSkillUseFacts
} from './hub-contracts.js';
import type { HubAcquisitionPatch, HubUseFactFilter, SkillHubStore } from './hub-store.js';

export const skillHubAcquisitionsTable = defineTable({
  name: 'skill_hub_acquisitions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    token: { type: 'text' },
    actor_user_id: { type: 'text' },
    source_key: { type: 'text' },
    remote_asset_id: { type: 'text' },
    publish_source: { type: 'text', nullable: true },
    requested_version: { type: 'text', nullable: true },
    actual_version: { type: 'text', nullable: true },
    archive_digest: { type: 'text', nullable: true },
    manifest_digest: { type: 'text', nullable: true },
    entry_content_digest: { type: 'text', nullable: true },
    source_kind: { type: 'text', nullable: true },
    source_url: { type: 'text', nullable: true },
    final_url: { type: 'text', nullable: true },
    fetched_at: { type: 'timestamp', nullable: true },
    inspection_version: { type: 'integer' },
    findings: { type: 'json' },
    status: { type: 'text' },
    failure: { type: 'json', nullable: true },
    installable: { type: 'boolean' },
    local_skill_id: { type: 'text', nullable: true },
    local_revision_id: { type: 'text', nullable: true },
    publication_digest: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    declared_digest: { type: 'text', nullable: true },
    preview_manifest_digest: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'token']],
  indexes: [
    { name: 'skill_hub_acquisitions_tenant_status', columns: ['tenant_id', 'status'] },
    { name: 'skill_hub_acquisitions_tenant_asset', columns: ['tenant_id', 'remote_asset_id'] }
  ]
});

export const skillUseFactsTable = defineTable({
  name: 'skill_use_facts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    principal_user_id: { type: 'text' },
    session_id: { type: 'text', nullable: true },
    input_id: { type: 'text', nullable: true },
    run_id: { type: 'text', nullable: true },
    call_id: { type: 'text', nullable: true },
    skill_id: { type: 'text' },
    revision_id: { type: 'text', nullable: true },
    publication_digest: { type: 'text', nullable: true },
    entry_content_digest: { type: 'text', nullable: true },
    reference_digests: { type: 'json' },
    use_kind: { type: 'text' },
    dedupe_key: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'dedupe_key']],
  indexes: [
    {
      name: 'skill_use_facts_tenant_skill_kind',
      columns: ['tenant_id', 'skill_id', 'use_kind']
    },
    { name: 'skill_use_facts_tenant_session', columns: ['tenant_id', 'session_id'] },
    { name: 'skill_use_facts_tenant_run', columns: ['tenant_id', 'run_id'] }
  ]
});

const ACQUISITION_COLUMNS = `id, tenant_id, token, actor_user_id, source_key, remote_asset_id,
  publish_source, requested_version, actual_version, archive_digest, declared_digest, preview_manifest_digest, manifest_digest,
  entry_content_digest, source_kind, source_url, final_url, fetched_at, inspection_version,
  findings, status, failure, installable, local_skill_id, local_revision_id, publication_digest,
  created_at, updated_at`;

const USE_FACT_COLUMNS = `id, tenant_id, principal_user_id, session_id, input_id, run_id, call_id, skill_id,
  revision_id, publication_digest, entry_content_digest, reference_digests, use_kind,
  dedupe_key, created_at`;

type Row = Record<string, EngineValue>;

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

const json = (value: EngineValue | undefined): unknown =>
  typeof value === 'string' ? JSON.parse(value) : null;

const toAcquisition = (row: Row): HubAcquisitionRecord => {
  const failure = json(row['failure']);
  const findings = json(row['findings']);
  const sourceKind = row['source_kind'];
  return {
    id: String(row['id']),
    token: String(row['token']),
    tenantId: String(row['tenant_id']),
    actorUserId: String(row['actor_user_id']),
    sourceKey: String(row['source_key']),
    remoteAssetId: String(row['remote_asset_id']),
    publishSource:
      row['publish_source'] === null
        ? undefined
        : (row['publish_source'] as HubAcquisitionRecord['publishSource']),
    requestedVersion: text(row['requested_version']),
    actualVersion: text(row['actual_version']),
    archiveDigest: text(row['archive_digest']),
    declaredDigest: text(row['declared_digest']),
    previewManifestDigest: text(row['preview_manifest_digest']),
    manifestDigest: text(row['manifest_digest']),
    entryContentDigest: text(row['entry_content_digest']),
    sourceKind: sourceKind === 'archive' || sourceKind === 'url' ? sourceKind : null,
    sourceUrl: text(row['source_url']),
    finalUrl: text(row['final_url']),
    fetchedAt: text(row['fetched_at']),
    inspectionVersion: Number(row['inspection_version']),
    findings: Array.isArray(findings) ? (findings as HubInspectionFinding[]) : [],
    status: row['status'] as HubAcquisitionStatus,
    failure: (failure as HubAcquisitionRecord['failure']) ?? null,
    installable: Number(row['installable']) === 1,
    localSkillId: text(row['local_skill_id']),
    localRevisionId: text(row['local_revision_id']),
    publicationDigest: text(row['publication_digest']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at'])
  };
};

const toUseFact = (row: Row): HubSkillUseFacts => {
  const references = json(row['reference_digests']);
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    principalUserId: String(row['principal_user_id']),
    sessionId: text(row['session_id']),
    inputId: text(row['input_id']),
    runId: text(row['run_id']),
    callId: text(row['call_id']),
    skillId: String(row['skill_id']),
    revisionId: text(row['revision_id']),
    publicationDigest: text(row['publication_digest']),
    entryContentDigest: text(row['entry_content_digest']),
    referenceDigests: Array.isArray(references) ? (references as string[]) : [],
    useKind: row['use_kind'] as HubSkillUseFacts['useKind'],
    dedupeKey: String(row['dedupe_key']),
    createdAt: String(row['created_at'])
  };
};

const iso = (value: string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

function patchAssignments(patch: HubAcquisitionPatch): { sets: string[]; values: EngineValue[] } {
  const sets: string[] = [];
  const values: EngineValue[] = [];
  const column = (name: string, value: EngineValue): void => {
    sets.push(`${name} = ?`);
    values.push(value);
  };
  if ('publishSource' in patch) column('publish_source', patch.publishSource ?? null);
  if ('requestedVersion' in patch) column('requested_version', patch.requestedVersion ?? null);
  if ('actualVersion' in patch) column('actual_version', patch.actualVersion ?? null);
  if ('declaredDigest' in patch) column('declared_digest', patch.declaredDigest ?? null);
  if ('previewManifestDigest' in patch)
    column('preview_manifest_digest', patch.previewManifestDigest ?? null);
  if ('archiveDigest' in patch) column('archive_digest', patch.archiveDigest ?? null);
  if ('manifestDigest' in patch) column('manifest_digest', patch.manifestDigest ?? null);
  if ('entryContentDigest' in patch)
    column('entry_content_digest', patch.entryContentDigest ?? null);
  if ('sourceKind' in patch) column('source_kind', patch.sourceKind ?? null);
  if ('sourceUrl' in patch) column('source_url', patch.sourceUrl ?? null);
  if ('finalUrl' in patch) column('final_url', patch.finalUrl ?? null);
  if ('fetchedAt' in patch) column('fetched_at', iso(patch.fetchedAt));
  if ('inspectionVersion' in patch) column('inspection_version', patch.inspectionVersion ?? 1);
  if ('findings' in patch) column('findings', JSON.stringify(patch.findings ?? []));
  if ('status' in patch && patch.status) column('status', patch.status);
  if ('failure' in patch) column('failure', patch.failure ? JSON.stringify(patch.failure) : null);
  if ('installable' in patch) column('installable', patch.installable ? 1 : 0);
  if ('localSkillId' in patch) column('local_skill_id', patch.localSkillId ?? null);
  if ('localRevisionId' in patch) column('local_revision_id', patch.localRevisionId ?? null);
  if ('publicationDigest' in patch) column('publication_digest', patch.publicationDigest ?? null);
  return { sets, values };
}

/** Hub acquisition receipts and use facts of every host. */
export class SqlSkillHubStore implements SkillHubStore {
  constructor(private readonly engine: StorageEngine) {}

  /** Serializes confirmations of one acquisition fingerprint across every process of the database. */
  withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.engine.coordinate(key, operation);
  }

  async insertAcquisition(record: HubAcquisitionRecord): Promise<'created' | 'conflict'> {
    const { rows } = await this.engine.query(
      `INSERT INTO skill_hub_acquisitions
         (id, tenant_id, token, actor_user_id, source_key, remote_asset_id, publish_source,
          requested_version, actual_version, archive_digest, manifest_digest, entry_content_digest,
          source_kind, source_url, final_url, fetched_at, inspection_version, findings, status,
          failure, installable, local_skill_id, local_revision_id, publication_digest, declared_digest,
          preview_manifest_digest, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id, token) DO NOTHING
       RETURNING id`,
      [
        record.id,
        record.tenantId,
        record.token,
        record.actorUserId,
        record.sourceKey,
        record.remoteAssetId,
        record.publishSource ?? null,
        record.requestedVersion,
        record.actualVersion,
        record.archiveDigest,
        record.manifestDigest,
        record.entryContentDigest,
        record.sourceKind,
        record.sourceUrl,
        record.finalUrl,
        iso(record.fetchedAt),
        record.inspectionVersion,
        JSON.stringify(record.findings),
        record.status,
        record.failure ? JSON.stringify(record.failure) : null,
        record.installable ? 1 : 0,
        record.localSkillId,
        record.localRevisionId,
        record.publicationDigest,
        record.declaredDigest ?? null,
        record.previewManifestDigest ?? null,
        new Date(record.createdAt).toISOString(),
        new Date(record.updatedAt).toISOString()
      ]
    );
    return rows.length === 1 ? 'created' : 'conflict';
  }

  private async by(
    tenantId: string,
    column: 'id' | 'token',
    value: string
  ): Promise<HubAcquisitionRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${ACQUISITION_COLUMNS} FROM skill_hub_acquisitions
          WHERE tenant_id = ? AND ${column} = ?`,
        [tenantId, value]
      )
    ).rows[0];
    return row ? toAcquisition(row) : null;
  }

  getAcquisition(tenantId: string, id: string): Promise<HubAcquisitionRecord | null> {
    return this.by(tenantId, 'id', id);
  }

  getAcquisitionByToken(tenantId: string, token: string): Promise<HubAcquisitionRecord | null> {
    return this.by(tenantId, 'token', token);
  }

  async findInstalledAcquisition(
    tenantId: string,
    sourceKey: string,
    remoteAssetId: string,
    actualVersion: string,
    archiveDigest: string,
    manifestDigest: string
  ): Promise<HubAcquisitionRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${ACQUISITION_COLUMNS} FROM skill_hub_acquisitions
          WHERE tenant_id = ? AND source_key = ? AND remote_asset_id = ?
            AND actual_version = ? AND archive_digest = ? AND manifest_digest = ? AND status = 'installed'
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [tenantId, sourceKey, remoteAssetId, actualVersion, archiveDigest, manifestDigest]
      )
    ).rows[0];
    return row ? toAcquisition(row) : null;
  }

  async transitionAcquisition(
    tenantId: string,
    id: string,
    expected: readonly HubAcquisitionStatus[],
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null> {
    const { sets, values } = patchAssignments(patch);
    if (sets.length === 0) return this.getAcquisition(tenantId, id);
    if (expected.length === 0) return null;
    const row = (
      await this.engine.query(
        `UPDATE skill_hub_acquisitions SET ${sets.join(', ')}, updated_at = ?
          WHERE tenant_id = ? AND id = ? AND status IN (${expected.map(() => '?').join(', ')})
          RETURNING ${ACQUISITION_COLUMNS}`,
        [...values, new Date().toISOString(), tenantId, id, ...expected]
      )
    ).rows[0];
    return row ? toAcquisition(row) : null;
  }

  async updateAcquisition(
    tenantId: string,
    id: string,
    patch: HubAcquisitionPatch
  ): Promise<HubAcquisitionRecord | null> {
    const { sets, values } = patchAssignments(patch);
    if (sets.length === 0) return this.getAcquisition(tenantId, id);
    const row = (
      await this.engine.query(
        `UPDATE skill_hub_acquisitions SET ${sets.join(', ')}, updated_at = ?
          WHERE tenant_id = ? AND id = ?
          RETURNING ${ACQUISITION_COLUMNS}`,
        [...values, new Date().toISOString(), tenantId, id]
      )
    ).rows[0];
    return row ? toAcquisition(row) : null;
  }

  async listAcquisitions(
    tenantId: string,
    filter: {
      status?: HubAcquisitionStatus;
      remoteAssetId?: string;
      limit?: number;
      before?: { createdAt: string; id: string };
    }
  ): Promise<HubAcquisitionRecord[]> {
    const conditions = ['tenant_id = ?'];
    const values: EngineValue[] = [tenantId];
    if (filter.status) {
      conditions.push('status = ?');
      values.push(filter.status);
    }
    if (filter.remoteAssetId) {
      conditions.push('remote_asset_id = ?');
      values.push(filter.remoteAssetId);
    }
    if (filter.before) {
      const before = new Date(filter.before.createdAt).toISOString();
      conditions.push('(created_at < ? OR (created_at = ? AND id < ?))');
      values.push(before, before, filter.before.id);
    }
    values.push(Math.min(filter.limit ?? 100, 500));
    const { rows } = await this.engine.query(
      `SELECT ${ACQUISITION_COLUMNS} FROM skill_hub_acquisitions
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      values
    );
    return rows.map(toAcquisition);
  }

  async findInstalledByLocalSkill(
    tenantId: string,
    localSkillId: string
  ): Promise<HubAcquisitionRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${ACQUISITION_COLUMNS} FROM skill_hub_acquisitions
         WHERE tenant_id = ? AND local_skill_id = ? AND status = 'installed'
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
        [tenantId, localSkillId]
      )
    ).rows[0];
    return row ? toAcquisition(row) : null;
  }

  async insertUseFact(fact: HubSkillUseFacts): Promise<'created' | 'replayed'> {
    const { rows } = await this.engine.query(
      `INSERT INTO skill_use_facts (${USE_FACT_COLUMNS})
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [
        fact.id,
        fact.tenantId,
        fact.principalUserId,
        fact.sessionId,
        fact.inputId,
        fact.runId,
        fact.callId,
        fact.skillId,
        fact.revisionId,
        fact.publicationDigest,
        fact.entryContentDigest,
        JSON.stringify(fact.referenceDigests),
        fact.useKind,
        fact.dedupeKey,
        new Date(fact.createdAt).toISOString()
      ]
    );
    return rows.length === 1 ? 'created' : 'replayed';
  }

  async listUseFacts(tenantId: string, filter: HubUseFactFilter): Promise<HubSkillUseFacts[]> {
    const conditions = ['tenant_id = ?'];
    const values: EngineValue[] = [tenantId];
    const optional: [string, string | undefined][] = [
      ['principal_user_id', filter.principalUserId],
      ['session_id', filter.sessionId],
      ['run_id', filter.runId],
      ['skill_id', filter.skillId],
      ['use_kind', filter.useKind]
    ];
    for (const [column, value] of optional)
      if (value) {
        conditions.push(`${column} = ?`);
        values.push(value);
      }
    values.push(Math.min(filter.limit ?? 200, 1000));
    const { rows } = await this.engine.query(
      `SELECT ${USE_FACT_COLUMNS} FROM skill_use_facts WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      values
    );
    return rows.map(toUseFact);
  }
}
