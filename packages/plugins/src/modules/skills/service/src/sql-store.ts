import { assetLocalization, type AssetLocalization } from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage';
import {
  StorageEngineError,
  defineTable,
  sqliteCommitFence,
  sqliteEngine,
  type CommitFence,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { assertExternalSkillTransition } from './external-source.js';
import { SkillState } from './memory.js';
import type { SkillStore, SkillStoreReader } from './store.js';
import {
  SkillError,
  type SkillAssetMetaRecord,
  type SkillDraftRecord,
  type SkillRecord,
  type SkillRevisionRecord,
  type SkillRevocationRecord
} from './types.js';

export const skillsTable = defineTable({
  name: 'skills',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    key: { type: 'text' },
    name: { type: 'json' },
    description: { type: 'json' },
    status: { type: 'text' },
    latest_revision_id: { type: 'text', nullable: true },
    latest_revision_number: { type: 'integer' },
    latest_revision_digest: { type: 'text', nullable: true },
    latest_revision_status: { type: 'text', nullable: true },
    latest_revision_revoked: { type: 'boolean' },
    latest_operations: { type: 'json' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    i18n: { type: 'json' },
    creation_evidence: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'key']]
});

export const skillRevisionsTable = defineTable({
  name: 'skill_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    skill_id: { type: 'text' },
    revision_number: { type: 'integer' },
    status: { type: 'text' },
    manifest: { type: 'json', nullable: true },
    manifest_digest: { type: 'text', nullable: true },
    source_digest: { type: 'text' },
    reason_codes: { type: 'json' },
    revoked: { type: 'boolean' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    native_build: { type: 'json', nullable: true },
    external_source: { type: 'json', nullable: true },
    imported_source: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'skill_id', 'revision_number']],
  indexes: [
    { name: 'skill_revisions_skill', columns: ['tenant_id', 'skill_id', 'revision_number'] }
  ]
});

export const skillRevisionRevocationsTable = defineTable({
  name: 'skill_revision_revocations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    revision_id: { type: 'text' },
    reason_code: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'revision_id']]
});

export const skillDraftsTable = defineTable({
  name: 'skill_drafts',
  columns: {
    tenant_id: { type: 'text' },
    skill_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    source_ref: { type: 'text' },
    source_digest: { type: 'text' },
    content: { type: 'text' },
    content_digest: { type: 'text' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'skill_id', 'owner_user_id']]
});

export const skillAssetsTable = defineTable({
  name: 'skill_assets',
  columns: {
    tenant_id: { type: 'text' },
    content_digest: { type: 'text' },
    media_type: { type: 'text' },
    size_bytes: { type: 'integer' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'content_digest']]
});

/** Advances with every write to a tenant's Skills, so a consumer can hold what it read. */
export const skillOwnerStateTable = defineTable({
  name: 'skill_owner_state',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    revision: { type: 'integer' }
  }
});

const SKILL_COLUMNS = `id, tenant_id, key, CAST(name AS TEXT) AS name,
  CAST(description AS TEXT) AS description, status, latest_revision_id, latest_revision_number,
  latest_revision_digest, latest_revision_status, latest_revision_revoked,
  CAST(latest_operations AS TEXT) AS latest_operations, created_by, created_at, updated_at,
  CAST(i18n AS TEXT) AS i18n, CAST(creation_evidence AS TEXT) AS creation_evidence`;
const REVISION_COLUMNS = `id, tenant_id, skill_id, revision_number, status,
  CAST(manifest AS TEXT) AS manifest, manifest_digest, source_digest,
  CAST(reason_codes AS TEXT) AS reason_codes, revoked, created_by, created_at,
  CAST(native_build AS TEXT) AS native_build, CAST(external_source AS TEXT) AS external_source,
  CAST(imported_source AS TEXT) AS imported_source`;
const REVOCATION_COLUMNS = 'id, tenant_id, revision_id, reason_code, created_by, created_at';
const DRAFT_COLUMNS =
  'tenant_id, skill_id, owner_user_id, source_ref, source_digest, content, content_digest, updated_at';
const ASSET_COLUMNS = 'tenant_id, content_digest, media_type, size_bytes, created_by, created_at';

type Row = Record<string, EngineValue>;

const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : JSON.parse(String(value));
const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);
const date = (value: EngineValue | undefined) => new Date(String(value));
const iso = (value: unknown) =>
  (value instanceof Date ? value : new Date(String(value))).toISOString();

function toSkill(row: Row): SkillRecord {
  const localization = assetLocalization({
    name: json(row['name']),
    description: json(row['description']),
    i18n: json(row['i18n'])
  });
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    key: String(row['key']),
    ...localization,
    name: localization.name ?? '',
    description: localization.description ?? '',
    status: String(row['status']) as SkillRecord['status'],
    latestRevisionId: text(row['latest_revision_id']),
    latestRevisionNumber: Number(row['latest_revision_number']),
    latestRevisionDigest: text(row['latest_revision_digest']),
    latestRevisionStatus: text(
      row['latest_revision_status']
    ) as SkillRecord['latestRevisionStatus'],
    latestRevisionRevoked: row['latest_revision_revoked'] === 1,
    latestOperations: (json(row['latest_operations']) as string[] | null) ?? [],
    createdBy: String(row['created_by']),
    createdAt: date(row['created_at']),
    creation: (json(row['creation_evidence']) as SkillRecord['creation']) ?? null,
    updatedAt: date(row['updated_at'])
  };
}

function toRevision(row: Row): SkillRevisionRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    skillId: String(row['skill_id']),
    nativeBuild: (json(row['native_build']) as SkillRevisionRecord['nativeBuild']) ?? null,
    externalSource: (json(row['external_source']) as SkillRevisionRecord['externalSource']) ?? null,
    importedSource: (json(row['imported_source']) as SkillRevisionRecord['importedSource']) ?? null,
    revisionNumber: Number(row['revision_number']),
    status: String(row['status']) as SkillRevisionRecord['status'],
    manifest: json(row['manifest']),
    manifestDigest: text(row['manifest_digest']),
    sourceDigest: String(row['source_digest']),
    reasonCodes: (json(row['reason_codes']) as string[] | null) ?? [],
    revoked: row['revoked'] === 1,
    createdBy: String(row['created_by']),
    createdAt: date(row['created_at'])
  };
}

function toRevocation(row: Row): SkillRevocationRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    revisionId: String(row['revision_id']),
    reasonCode: String(row['reason_code']),
    createdBy: String(row['created_by']),
    createdAt: date(row['created_at'])
  };
}

function toDraft(row: Row): SkillDraftRecord {
  return {
    tenantId: String(row['tenant_id']),
    skillId: String(row['skill_id']),
    ownerUserId: String(row['owner_user_id']),
    sourceRef: String(row['source_ref']),
    sourceDigest: String(row['source_digest']),
    content: String(row['content']),
    contentDigest: String(row['content_digest']),
    updatedAt: date(row['updated_at'])
  };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The Web host's former `keeco_merge_asset_i18n`: each locale's messages are
 * merged with the patch winning, and the patch's default locale replaces the
 * stored one only when it names one.
 */
export function mergeAssetI18n(base: unknown, patch: unknown) {
  const stored = object(object(base)['translations']);
  const next = object(object(patch)['translations']);
  const translations: Record<string, Record<string, unknown>> = {};
  for (const locale of new Set([...Object.keys(stored), ...Object.keys(next)]))
    translations[locale] = { ...object(stored[locale]), ...object(next[locale]) };
  const locale = [object(patch)['defaultLocale'], object(base)['defaultLocale']].find(
    (value) => typeof value === 'string'
  );
  return { defaultLocale: (locale as string | undefined) ?? 'zh-CN', translations };
}

/** The profile columns after `localization` is applied to the stored row. */
function profileColumns(row: Row, localization: AssetLocalization): string[] {
  return [
    localization.name === undefined ? String(row['name']) : JSON.stringify(localization.name),
    localization.description === undefined
      ? String(row['description'])
      : JSON.stringify(localization.description),
    JSON.stringify(mergeAssetI18n(json(row['i18n']), localization.i18n ?? {}))
  ];
}

const SKILL_INSERT = `INSERT INTO skills (id, tenant_id, key, name, description, status,
  latest_revision_id, latest_revision_number, latest_revision_digest, latest_revision_status,
  latest_revision_revoked, latest_operations, created_by, created_at, updated_at, i18n,
  creation_evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function skillValues(record: SkillRecord): EngineValue[] {
  const localization = assetLocalization(record);
  return [
    record.id,
    record.tenantId,
    record.key,
    JSON.stringify(localization.name ?? ''),
    JSON.stringify(localization.description ?? ''),
    record.status,
    record.latestRevisionId ?? null,
    record.latestRevisionNumber ?? 0,
    record.latestRevisionDigest ?? null,
    record.latestRevisionStatus ?? null,
    record.latestRevisionRevoked ? 1 : 0,
    JSON.stringify(record.latestOperations ?? []),
    record.createdBy,
    iso(record.createdAt),
    iso(record.updatedAt ?? record.createdAt),
    JSON.stringify(record.i18n ?? { defaultLocale: 'zh-CN', translations: {} }),
    JSON.stringify(record.creation ?? null)
  ];
}

const REVISION_INSERT = `INSERT INTO skill_revisions (id, tenant_id, skill_id, revision_number,
  status, manifest, manifest_digest, source_digest, reason_codes, revoked, created_by, created_at,
  native_build, external_source, imported_source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function revisionValues(revision: SkillRevisionRecord): EngineValue[] {
  return [
    revision.id,
    revision.tenantId,
    revision.skillId,
    revision.revisionNumber,
    revision.status,
    revision.manifest === null || revision.manifest === undefined
      ? null
      : JSON.stringify(revision.manifest),
    revision.manifestDigest ?? null,
    revision.sourceDigest,
    JSON.stringify(revision.reasonCodes ?? []),
    revision.revoked ? 1 : 0,
    revision.createdBy,
    iso(revision.createdAt),
    JSON.stringify(revision.nativeBuild ?? null),
    JSON.stringify(revision.externalSource ?? null),
    JSON.stringify(revision.importedSource ?? null)
  ];
}

const REVOCATION_INSERT = `INSERT INTO skill_revision_revocations (id, tenant_id, revision_id,
  reason_code, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`;

function revocationValues(revocation: SkillRevocationRecord): EngineValue[] {
  return [
    revocation.id,
    revocation.tenantId,
    revocation.revisionId,
    revocation.reasonCode,
    revocation.createdBy,
    iso(revocation.createdAt)
  ];
}

const DRAFT_INSERT = `INSERT INTO skill_drafts (${DRAFT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

function draftValues(draft: SkillDraftRecord): EngineValue[] {
  return [
    draft.tenantId,
    draft.skillId,
    draft.ownerUserId,
    draft.sourceRef,
    draft.sourceDigest,
    draft.content,
    draft.contentDigest,
    iso(draft.updatedAt)
  ];
}

const ASSET_INSERT = `INSERT INTO skill_assets (${ASSET_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`;

function assetValues(asset: SkillAssetMetaRecord): EngineValue[] {
  return [
    asset.tenantId,
    asset.contentDigest,
    asset.mediaType,
    asset.sizeBytes,
    asset.createdBy,
    iso(asset.createdAt)
  ];
}

function advance(tenantId: string): EngineStatement {
  return {
    sql: `INSERT INTO skill_owner_state (tenant_id, revision) VALUES (?, 1)
          ON CONFLICT (tenant_id) DO UPDATE SET revision = skill_owner_state.revision + 1`,
    params: [tenantId]
  };
}

/** Taken by every writer of a skill row, before it writes the row. */
function skillLockKey(tenantId: string, skillId: string): string {
  return `skills/${tenantId}/${skillId}`;
}

function draftConflict(message: string): (error: unknown) => never {
  return (error) => {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw new SkillError('skill_conflict', message);
    throw error;
  };
}

export interface SqlSkillStoreOptions {
  /**
   * Holds the given reads true until every transaction the task commits;
   * a host without one offers no consumer commit guard.
   */
  readonly readCommitFence?: CommitFence;
}

/**
 * Skills on the host's engine. A transaction that decides on a skill row
 * first takes its lock and writes the row, which also holds it against
 * writers that take no lock.
 */
export class SqlSkillStore implements SkillStore {
  readonly withReadCommitGuard?: <T>(tenantId: string, task: () => Promise<T>) => Promise<T>;

  constructor(
    private readonly engine: StorageEngine,
    options: SqlSkillStoreOptions = {}
  ) {
    const fence = options.readCommitFence;
    if (fence)
      this.withReadCommitGuard = async (tenantId, task) => {
        const row = (
          await engine.query('SELECT revision FROM skill_owner_state WHERE tenant_id = ?', [
            tenantId
          ])
        ).rows[0];
        if (!row) throw new SkillError('skill_not_found', 'Skill source state is unavailable');
        return fence(
          [
            {
              sql: 'SELECT revision FROM skill_owner_state WHERE tenant_id = ? AND revision = ?',
              params: [tenantId, Number(row['revision'])],
              expectRows: 1
            }
          ],
          task
        );
      };
  }

  readOnly(): SkillStoreReader {
    return {
      getSkill: (tenantId, key) => this.getSkill(tenantId, key),
      getRevision: (tenantId, id) => this.getRevision(tenantId, id),
      listRevisions: (tenantId, skillId) => this.listRevisions(tenantId, skillId)
    };
  }

  /** Locks and writes the skill row first; null when it does not exist. */
  private async holdSkill(tx: StorageTransaction, tenantId: string, id: string) {
    await tx.lock(skillLockKey(tenantId, id));
    return (
      await tx.query(
        `UPDATE skills SET updated_at = updated_at WHERE tenant_id = ? AND id = ?
         RETURNING ${SKILL_COLUMNS}`,
        [tenantId, id]
      )
    ).rows[0];
  }

  async createSkill(record: SkillRecord): Promise<'created' | 'conflict'> {
    const [created] = await this.engine.transaction([
      {
        sql: `${SKILL_INSERT} ON CONFLICT (tenant_id, key) DO NOTHING RETURNING id`,
        params: skillValues({
          ...record,
          latestRevisionId: null,
          latestRevisionNumber: 0,
          latestRevisionDigest: null,
          latestRevisionStatus: null,
          latestRevisionRevoked: false,
          updatedAt: record.createdAt
        })
      },
      advance(record.tenantId)
    ]);
    return created!.rows.length === 1 ? 'created' : 'conflict';
  }

  updateSkillProfile(
    tenantId: string,
    id: string,
    localization: AssetLocalization,
    now: Date,
    expectedLatestRevisionId?: string | null
  ): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      const row = await this.holdSkill(tx, tenantId, id);
      if (
        !row ||
        (expectedLatestRevisionId !== undefined &&
          (row['status'] !== 'active' ||
            text(row['latest_revision_id']) !== expectedLatestRevisionId))
      )
        return false;
      await tx.transaction([
        {
          sql: 'UPDATE skills SET name = ?, description = ?, i18n = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
          params: [...profileColumns(row, localization), now.toISOString(), tenantId, id]
        },
        advance(tenantId)
      ]);
      return true;
    });
  }

  updateSkillStatus(
    tenantId: string,
    id: string,
    status: SkillRecord['status'],
    now: Date
  ): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      if (!(await this.holdSkill(tx, tenantId, id))) return false;
      await tx.transaction([
        {
          sql: 'UPDATE skills SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
          params: [status, now.toISOString(), tenantId, id]
        },
        advance(tenantId)
      ]);
      return true;
    });
  }

  async getSkill(
    tenantId: string,
    key: { id?: string; key?: string }
  ): Promise<SkillRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${SKILL_COLUMNS} FROM skills WHERE tenant_id = ? AND ${key.id ? 'id' : 'key'} = ?`,
        [tenantId, (key.id || key.key) ?? null]
      )
    ).rows[0];
    return row ? toSkill(row) : null;
  }

  async listSkills(tenantId: string, limit: number, offset = 0): Promise<SkillRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${SKILL_COLUMNS} FROM skills WHERE tenant_id = ?
       ORDER BY created_at, id LIMIT ? OFFSET ?`,
      [tenantId, limit, offset]
    );
    return rows.map(toSkill);
  }

  async putDraft(record: SkillDraftRecord, expectedContentDigest?: string | null): Promise<void> {
    const values = draftValues(record);
    if (typeof expectedContentDigest === 'string') {
      await this.engine
        .transaction([
          {
            sql: `UPDATE skill_drafts SET source_ref = ?, source_digest = ?, content = ?,
                    content_digest = ?, updated_at = ?
                  WHERE tenant_id = ? AND skill_id = ? AND owner_user_id = ?
                    AND (content_digest = ? OR content_digest = ?)`,
            params: [
              ...values.slice(3),
              ...values.slice(0, 3),
              expectedContentDigest,
              record.contentDigest
            ],
            expectRows: 1
          },
          advance(record.tenantId)
        ])
        .catch(draftConflict('Skill draft changed before this save'));
      return;
    }
    await this.engine
      .transaction([
        {
          sql: `${DRAFT_INSERT}
                ON CONFLICT (tenant_id, skill_id, owner_user_id) DO UPDATE SET
                  source_ref = excluded.source_ref, source_digest = excluded.source_digest,
                  content = excluded.content, content_digest = excluded.content_digest,
                  updated_at = excluded.updated_at
                ${expectedContentDigest === null ? 'WHERE skill_drafts.content_digest = excluded.content_digest' : ''}`,
          params: values,
          expectRows: 1
        },
        advance(record.tenantId)
      ])
      .catch(draftConflict('Skill draft already exists'));
  }

  async getDraft(
    tenantId: string,
    skillId: string,
    ownerUserId: string
  ): Promise<SkillDraftRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${DRAFT_COLUMNS} FROM skill_drafts
          WHERE tenant_id = ? AND skill_id = ? AND owner_user_id = ?`,
        [tenantId, skillId, ownerUserId]
      )
    ).rows[0];
    return row ? toDraft(row) : null;
  }

  async deleteDraft(tenantId: string, skillId: string, ownerUserId: string): Promise<boolean> {
    const [deleted] = await this.engine.transaction([
      {
        sql: 'DELETE FROM skill_drafts WHERE tenant_id = ? AND skill_id = ? AND owner_user_id = ?',
        params: [tenantId, skillId, ownerUserId]
      },
      advance(tenantId)
    ]);
    return deleted!.changes === 1;
  }

  appendRevision(
    input: Parameters<SkillStore['appendRevision']>[0]
  ): Promise<{ revision: SkillRevisionRecord; action: 'created' | 'skipped' }> {
    return this.engine.transact(async (tx) => {
      const row = await this.holdSkill(tx, input.tenantId, input.skillId);
      if (!row) throw new SkillError('skill_not_found', 'skill not found');
      const skill = toSkill(row);
      if (input.expectedDraft) {
        const expected = input.expectedDraft;
        const draft = await tx
          .guard([
            {
              sql: 'SELECT content_digest FROM skill_drafts WHERE tenant_id = ? AND skill_id = ? AND owner_user_id = ?',
              params: [input.tenantId, input.skillId, expected.ownerUserId],
              expectRows: 1
            }
          ])
          .catch((error: unknown) => {
            if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
              return null;
            throw error;
          });
        if (
          draft?.[0]?.rows[0]?.['content_digest'] !== expected.contentDigest ||
          skill.createdBy !== expected.ownerUserId ||
          (expected.localization !== undefined &&
            JSON.stringify(assetLocalization(skill)) !== JSON.stringify(expected.localization)) ||
          JSON.stringify(skill.name) !== JSON.stringify(expected.name) ||
          JSON.stringify(skill.description) !== JSON.stringify(expected.description)
        )
          throw new SkillError('skill_conflict', 'Confirmed Skill draft changed');
      }
      if (skill.status !== 'active')
        throw new SkillError('skill_archived', 'archived skills accept no new revisions');
      if (
        input.expectedLatestRevisionId !== undefined &&
        skill.latestRevisionId !== input.expectedLatestRevisionId
      )
        throw new SkillError('skill_conflict', 'Skill latest revision changed');
      if (
        input.skipIfLatestDigest !== undefined &&
        skill.latestRevisionDigest === input.skipIfLatestDigest &&
        skill.latestRevisionStatus === 'ready' &&
        !skill.latestRevisionRevoked &&
        skill.latestRevisionId !== null
      ) {
        const latest = (
          await tx.query(
            `SELECT ${REVISION_COLUMNS} FROM skill_revisions WHERE tenant_id = ? AND id = ?`,
            [input.tenantId, skill.latestRevisionId]
          )
        ).rows[0];
        if (latest) return { revision: toRevision(latest), action: 'skipped' as const };
      }
      const revisionNumber = skill.latestRevisionNumber + 1;
      const partial = input.make(revisionNumber, skill.latestRevisionId);
      const previous = (
        await tx.query(
          `SELECT ${REVISION_COLUMNS} FROM skill_revisions WHERE tenant_id = ? AND skill_id = ?`,
          [input.tenantId, input.skillId]
        )
      ).rows;
      assertExternalSkillTransition(previous.map(toRevision), partial);
      const operations = partial.manifest
        ? ((partial.manifest as { operations?: string[] }).operations ?? [])
        : [];
      const [name, description, i18n] = input.profile
        ? profileColumns(row, input.profile)
        : [String(row['name']), String(row['description']), String(row['i18n'])];
      await tx.transaction([
        {
          sql: REVISION_INSERT,
          params: revisionValues({
            ...partial,
            tenantId: input.tenantId,
            skillId: input.skillId,
            revisionNumber
          })
        },
        {
          sql: `UPDATE skills SET latest_revision_id = ?, latest_revision_number = ?,
                  latest_revision_digest = ?, latest_revision_status = ?,
                  latest_revision_revoked = ?, latest_operations = ?, updated_at = ?,
                  name = ?, description = ?, i18n = ?
                WHERE tenant_id = ? AND id = ?`,
          params: [
            partial.id,
            revisionNumber,
            partial.manifestDigest,
            partial.status,
            0,
            JSON.stringify(operations),
            input.now.toISOString(),
            name!,
            description!,
            i18n!,
            input.tenantId,
            input.skillId
          ]
        },
        advance(input.tenantId)
      ]);
      const inserted = (
        await tx.query(
          `SELECT ${REVISION_COLUMNS} FROM skill_revisions WHERE tenant_id = ? AND id = ?`,
          [input.tenantId, partial.id]
        )
      ).rows[0]!;
      return { revision: toRevision(inserted), action: 'created' as const };
    });
  }

  async getRevision(tenantId: string, id: string): Promise<SkillRevisionRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${REVISION_COLUMNS} FROM skill_revisions WHERE tenant_id = ? AND id = ?`,
        [tenantId, id]
      )
    ).rows[0];
    return row ? toRevision(row) : null;
  }

  async listRevisions(tenantId: string, skillId: string): Promise<SkillRevisionRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${REVISION_COLUMNS} FROM skill_revisions WHERE tenant_id = ? AND skill_id = ?
       ORDER BY revision_number`,
      [tenantId, skillId]
    );
    return rows.map(toRevision);
  }

  revokeRevision(input: {
    tenantId: string;
    revisionId: string;
    revocation: SkillRevocationRecord;
    now: Date;
  }): Promise<{ revocation: SkillRevocationRecord; replayed: boolean }> {
    return this.engine.transact(async (tx) => {
      const owner = (
        await tx.query('SELECT skill_id FROM skill_revisions WHERE tenant_id = ? AND id = ?', [
          input.tenantId,
          input.revisionId
        ])
      ).rows[0];
      if (!owner) throw new SkillError('revision_not_found', 'revision not found');
      await tx.lock(skillLockKey(input.tenantId, String(owner['skill_id'])));
      const held = (
        await tx.query(
          `UPDATE skill_revisions SET revoked = revoked WHERE tenant_id = ? AND id = ?
           RETURNING revoked`,
          [input.tenantId, input.revisionId]
        )
      ).rows[0]!;
      if (held['revoked'] === 1) {
        const existing = (
          await tx.query(
            `SELECT ${REVOCATION_COLUMNS} FROM skill_revision_revocations
              WHERE tenant_id = ? AND revision_id = ?`,
            [input.tenantId, input.revisionId]
          )
        ).rows[0];
        if (existing) return { revocation: toRevocation(existing), replayed: true };
      }
      await tx.transaction([
        {
          sql: REVOCATION_INSERT,
          params: revocationValues({
            ...input.revocation,
            tenantId: input.tenantId,
            revisionId: input.revisionId
          })
        },
        {
          sql: 'UPDATE skill_revisions SET revoked = ? WHERE tenant_id = ? AND id = ?',
          params: [1, input.tenantId, input.revisionId]
        },
        {
          sql: `UPDATE skills SET latest_revision_revoked = ?, updated_at = ?
                WHERE tenant_id = ? AND latest_revision_id = ?`,
          params: [1, input.now.toISOString(), input.tenantId, input.revisionId]
        },
        advance(input.tenantId)
      ]);
      const inserted = (
        await tx.query(
          `SELECT ${REVOCATION_COLUMNS} FROM skill_revision_revocations
            WHERE tenant_id = ? AND revision_id = ?`,
          [input.tenantId, input.revisionId]
        )
      ).rows[0]!;
      return { revocation: toRevocation(inserted), replayed: false };
    });
  }

  async getRevocation(tenantId: string, revisionId: string): Promise<SkillRevocationRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${REVOCATION_COLUMNS} FROM skill_revision_revocations
          WHERE tenant_id = ? AND revision_id = ?`,
        [tenantId, revisionId]
      )
    ).rows[0];
    return row ? toRevocation(row) : null;
  }

  async putAssetMeta(record: SkillAssetMetaRecord): Promise<'created' | 'exists'> {
    const [inserted] = await this.engine.transaction([
      {
        sql: `${ASSET_INSERT} ON CONFLICT (tenant_id, content_digest) DO NOTHING RETURNING content_digest`,
        params: assetValues(record)
      },
      advance(record.tenantId)
    ]);
    return inserted!.rows.length === 1 ? 'created' : 'exists';
  }

  async getAssetMeta(
    tenantId: string,
    contentDigest: string
  ): Promise<SkillAssetMetaRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${ASSET_COLUMNS} FROM skill_assets WHERE tenant_id = ? AND content_digest = ?`,
        [tenantId, contentDigest]
      )
    ).rows[0];
    return row
      ? {
          tenantId: String(row['tenant_id']),
          contentDigest: String(row['content_digest']),
          mediaType: String(row['media_type']),
          sizeBytes: Number(row['size_bytes']),
          createdBy: String(row['created_by']),
          createdAt: date(row['created_at'])
        }
      : null;
  }
}

/** Writes one tenant's former JSON state as rows, once. */
async function convertSource(engine: StorageEngine, source: Row): Promise<void> {
  const tenantId = String(source['tenant_id']);
  const snapshot = new SkillState(
    JSON.parse(String(source['state'])) as Record<string, [string, unknown][]>
  ).snapshot();
  const records = <T>(field: string) => (snapshot[field] ?? []).map(([, value]) => value as T);
  await engine.transact(async (tx) => {
    const claimed = await tx.query(
      'UPDATE skill_relational_sources SET converted_at = ? WHERE tenant_id = ? AND converted_at IS NULL',
      [new Date().toISOString(), tenantId]
    );
    if (claimed.changes !== 1) return;
    await tx.transaction([
      ...records<SkillRecord>('skills').map((record) => ({
        sql: SKILL_INSERT,
        params: skillValues(record)
      })),
      ...records<SkillRevisionRecord>('revisions').map((record) => ({
        sql: REVISION_INSERT,
        params: revisionValues(record)
      })),
      ...records<SkillRevocationRecord>('revocations').map((record) => ({
        sql: REVOCATION_INSERT,
        params: revocationValues(record)
      })),
      ...records<SkillDraftRecord>('drafts').map((record) => ({
        sql: DRAFT_INSERT,
        params: draftValues(record)
      })),
      ...records<SkillAssetMetaRecord>('assets').map((record) => ({
        sql: ASSET_INSERT,
        params: assetValues(record)
      })),
      advance(tenantId)
    ]);
  });
}

/**
 * A skill created under a local account the host owner replaced belongs to
 * that owner. Only the owning column changes; the first original of each
 * tenant is kept in `skill_local_owner_backup`.
 */
async function rekeyLocalOwners(engine: StorageEngine): Promise<void> {
  if (
    !(
      await engine.query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_owner_legacy_accounts'"
      )
    ).rows.length
  )
    return;
  await engine.transact(async (tx) => {
    const { rows } = await tx.query(
      `SELECT s.id, s.tenant_id, s.created_by, a.owner_id FROM skills s
         JOIN host_owner_legacy_accounts a ON a.account_id = s.created_by
         JOIN host_owners h ON h.owner_id = a.owner_id AND h.tenant_id = s.tenant_id
        ORDER BY s.tenant_id, s.id`
    );
    for (const tenantId of new Set(rows.map((row) => String(row['tenant_id'])))) {
      const owned = rows.filter((row) => row['tenant_id'] === tenantId);
      const revision = (
        await tx.query('SELECT revision FROM skill_owner_state WHERE tenant_id = ?', [tenantId])
      ).rows[0]?.['revision'];
      await tx.transaction([
        {
          sql: `INSERT INTO skill_local_owner_backup (tenant_id, revision, state) VALUES (?, ?, ?)
                ON CONFLICT (tenant_id) DO NOTHING`,
          params: [
            tenantId,
            Number(revision ?? 0),
            JSON.stringify({
              skills: owned.map((row) => [row['id'], { createdBy: row['created_by'] }])
            })
          ]
        },
        ...owned.map((row) => ({
          sql: 'UPDATE skills SET created_by = ? WHERE tenant_id = ? AND id = ?',
          params: [row['owner_id']!, tenantId, row['id']!]
        })),
        advance(tenantId)
      ]);
    }
  });
}

/**
 * A SQLite host creates the schema when it opens, writes the tenants' former
 * JSON state as rows and keeps that state in `skill_relational_sources`.
 */
export async function openSqliteSkillStore(db: SqliteDatabase): Promise<SqlSkillStore> {
  await db.migrate('skills', 1, [
    {
      sql: 'CREATE TABLE skill_owner_state(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL)'
    }
  ]);
  await db.migrate('asset-i18n-skills', 1, [
    {
      sql: 'CREATE TABLE skill_i18n_backup(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL)'
    }
  ]);
  await db.migrate('skill-local-owner', 1, [
    {
      sql: 'CREATE TABLE skill_local_owner_backup(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL)'
    }
  ]);
  await db.migrate(
    'skill-relational',
    1,
    [
      {
        sql: `CREATE TABLE skill_relational_sources (tenant_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL, state TEXT NOT NULL, converted_at TEXT)`
      },
      {
        sql: 'INSERT INTO skill_relational_sources (tenant_id, revision, state) SELECT tenant_id, revision, state FROM skill_owner_state'
      },
      {
        sql: 'CREATE TABLE skill_owner_state_next (tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)'
      },
      {
        sql: 'INSERT INTO skill_owner_state_next (tenant_id, revision) SELECT tenant_id, revision FROM skill_owner_state'
      },
      { sql: 'DROP TABLE skill_owner_state' },
      { sql: 'ALTER TABLE skill_owner_state_next RENAME TO skill_owner_state' },
      {
        sql: `CREATE TABLE skills (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL,
        name TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL,
        latest_revision_id TEXT, latest_revision_number INTEGER NOT NULL DEFAULT 0,
        latest_revision_digest TEXT, latest_revision_status TEXT,
        latest_revision_revoked INTEGER NOT NULL DEFAULT 0, latest_operations TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        i18n TEXT NOT NULL, creation_evidence TEXT, UNIQUE (tenant_id, key))`
      },
      {
        sql: `CREATE TABLE skill_revisions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
        skill_id TEXT NOT NULL, revision_number INTEGER NOT NULL, status TEXT NOT NULL,
        manifest TEXT, manifest_digest TEXT, source_digest TEXT NOT NULL,
        reason_codes TEXT NOT NULL, revoked INTEGER NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, native_build TEXT, external_source TEXT, imported_source TEXT,
        UNIQUE (tenant_id, skill_id, revision_number))`
      },
      {
        sql: 'CREATE INDEX skill_revisions_skill ON skill_revisions (tenant_id, skill_id, revision_number)'
      },
      {
        sql: `CREATE TABLE skill_revision_revocations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
        revision_id TEXT NOT NULL, reason_code TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE (tenant_id, revision_id))`
      },
      {
        sql: `CREATE TABLE skill_drafts (tenant_id TEXT NOT NULL, skill_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL, source_ref TEXT NOT NULL, source_digest TEXT NOT NULL,
        content TEXT NOT NULL, content_digest TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, skill_id, owner_user_id))`
      },
      {
        sql: `CREATE TABLE skill_assets (tenant_id TEXT NOT NULL, content_digest TEXT NOT NULL,
        media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, PRIMARY KEY (tenant_id, content_digest))`
      }
    ],
    { rebuild: true }
  );
  const engine = sqliteEngine(db);
  for (const source of (
    await engine.query(
      'SELECT tenant_id, state FROM skill_relational_sources WHERE converted_at IS NULL'
    )
  ).rows)
    await convertSource(engine, source);
  await rekeyLocalOwners(engine);
  const fence = sqliteCommitFence(db);
  return new SqlSkillStore(engine, {
    readCommitFence: (guards, task) =>
      db.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
        db.withReadConsumerGuard(() => fence(guards, task))
      )
  });
}
