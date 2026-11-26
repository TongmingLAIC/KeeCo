import { applyDomainMigrations } from '@keeco/storage/driver';
import { mergeAssetLocalization } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage/local';
import {
  TagsError,
  type Tag,
  type TagStore,
  type TagsTx,
  type TagsTransactor,
  type TagsAuditWriter,
  type TagsAuditEntry,
  type ListQuery,
  type ListResult,
  type CreateCommand,
  type UpdateCommand,
  type TagUsageReader,
  type TagUsageSnapshot
} from '@keeco/tags';

class TagTransaction implements TagsTx {
  readonly tagsTx = 'tags-tx';
  readonly statements: SqliteStatement[] = [];
  active = true;
  constructor(readonly database: SqliteDatabase) {}
}
const notFound = () => new TagsError('not_found', 'tag_not_found', 'Tag does not exist.');
const decode = (body: string): Tag => {
  const row = JSON.parse(body) as Tag;
  return { ...row, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt) };
};

/** Mutations and audits join a single guarded batch on the application owner. */
export class SqliteTags implements TagStore, TagsTransactor, TagsAuditWriter, TagUsageReader {
  private constructor(private readonly database: SqliteDatabase) {}
  static async open(database: SqliteDatabase) {
    await applyDomainMigrations(database, 'global-tags', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE global_tags (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL CHECK(json_valid(record)))`
          },
          {
            sql: `CREATE TABLE tags_audit_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,actor_user_id TEXT NOT NULL,action TEXT NOT NULL,resource_id TEXT NOT NULL,
        payload TEXT NOT NULL,created_at TEXT NOT NULL)`
          }
        ]
      },
      {
        version: 2,
        statements: [
          { sql: 'ALTER TABLE tags_audit_log ADD COLUMN id TEXT' },
          {
            sql: 'CREATE UNIQUE INDEX tags_audit_log_identity ON tags_audit_log(id) WHERE id IS NOT NULL'
          }
        ]
      }
    ]);
    return new SqliteTags(database);
  }
  async within<T>(work: (tx: TagsTx) => Promise<T>) {
    return this.database.coordinate('global-tags', async () => {
      const tx = new TagTransaction(this.database);
      try {
        const result = await work(tx);
        if (tx.statements.length) await this.database.transaction(tx.statements);
        return result;
      } finally {
        tx.active = false;
      }
    });
  }
  private stage(tx: TagsTx, statements: SqliteStatement[]) {
    if (!(tx instanceof TagTransaction) || tx.database !== this.database || !tx.active)
      throw Error('foreign_or_closed_tags_transaction');
    tx.statements.push(...statements);
  }
  async list(query: ListQuery): Promise<ListResult> {
    const fields = {
      sort_order: 'sortOrder',
      label: 'label',
      type: 'type',
      status: 'status',
      updated_at: 'updatedAt',
      usage_count: 'usageCount'
    };
    const field = fields[query.sort];
    if (!field || !['asc', 'desc'].includes(query.order)) throw Error('invalid_tags_order');
    // Search the text a reader sees, as the PostgreSQL store does. The record
    // also holds status, theme and timestamps that every tag shares.
    const text = ['label', 'badge', 'type', 'description', 'i18n']
      .map((key) => `coalesce(json_extract(t.record,'$.${key}'),'')`)
      .join(" || ' ' || ");
    const filter = `(?1='' OR json_extract(t.record,'$.type')=?1)
      AND (?2='' OR json_extract(t.record,'$.status')=?2) AND (?4='' OR t.id=?4)
      AND (?3='' OR lower(${text}) LIKE '%' || lower(?3) || '%')`;
    const params = [query.type, query.status, query.search, query.id ?? ''];
    const usage = `(SELECT count(DISTINCT m.id) FROM model_catalog_entries m
      WHERE m.entity='model' AND m.deleted=0 AND (EXISTS(SELECT 1 FROM json_each(m.record,'$.modelTypes') j WHERE j.value=t.id)
        OR EXISTS(SELECT 1 FROM json_each(m.record,'$.modelFeatures') j WHERE j.value=t.id)))`;
    const [total, page] = await this.database.transaction([
      { sql: `SELECT count(*) AS n FROM global_tags t WHERE ${filter}`, params },
      {
        sql: `SELECT t.record, ${usage} AS usage_count FROM global_tags t WHERE ${filter}
        ORDER BY ${query.sort === 'usage_count' ? 'usage_count' : `json_extract(t.record,'$.${field}')`} ${query.order},
        json_extract(t.record,'$.label') ASC,t.id ASC LIMIT ?5 OFFSET ?6`,
        params: [...params, query.pageSize, query.offset]
      }
    ]);
    return {
      total: Number(total!.rows[0]!.n),
      items: page!.rows.map((row) => ({
        ...decode(String(row.record)),
        usageCount: Number(row.usage_count)
      })),
      usageUnavailable: ['agents']
    };
  }
  async listByIds(ids: readonly string[], _tx?: TagsTx) {
    if (!ids.length) return [];
    const rows = (
      await this.database.query(
        `SELECT record FROM global_tags WHERE id IN (SELECT value FROM json_each(?))
      AND json_extract(record,'$.status')='active' ORDER BY json_extract(record,'$.sortOrder'),json_extract(record,'$.label'),id`,
        [JSON.stringify(ids)]
      )
    ).rows;
    return rows.map((row) => decode(String(row.record)));
  }
  async create(command: CreateCommand, tx?: TagsTx): Promise<Tag> {
    if (!tx) return this.within((scope) => this.create(command, scope));
    const now = new Date();
    const tag: Tag = {
      ...command,
      id: newEntityId(),
      status: command.status as Tag['status'],
      usageCount: 0,
      createdAt: now,
      updatedAt: now
    };
    this.stage(tx, [
      {
        sql: 'INSERT INTO global_tags(id,revision,record) VALUES (?,1,?)',
        params: [tag.id, JSON.stringify(tag)],
        expectRows: 1
      }
    ]);
    return tag;
  }
  async update(id: string, command: UpdateCommand, tx?: TagsTx): Promise<Tag> {
    if (!tx) return this.within((scope) => this.update(id, command, scope));
    const row = (
      await this.database.query('SELECT revision,record FROM global_tags WHERE id=?', [id])
    ).rows[0];
    if (!row) throw notFound();
    const existing = decode(String(row.record));
    const fields = Object.fromEntries(
      Object.entries(command).filter(([, value]) => value !== undefined)
    );
    const tag: Tag = {
      ...existing,
      ...fields,
      ...mergeAssetLocalization(existing, command),
      label: command.label ?? existing.label,
      description: command.description ?? existing.description,
      updatedAt: new Date()
    };
    this.stage(tx, [
      {
        sql: 'UPDATE global_tags SET record=?,revision=revision+1 WHERE id=? AND revision=?',
        params: [JSON.stringify(tag), id, Number(row.revision)],
        expectRows: 1
      }
    ]);
    return tag;
  }
  async delete(id: string, tx?: TagsTx): Promise<void> {
    if (!tx) return this.within((scope) => this.delete(id, scope));
    const row = (await this.database.query('SELECT revision FROM global_tags WHERE id=?', [id]))
      .rows[0];
    if (!row) throw notFound();
    this.stage(tx, [
      {
        sql: 'DELETE FROM global_tags WHERE id=? AND revision=?',
        params: [id, Number(row.revision)],
        expectRows: 1
      }
    ]);
  }
  async record(entry: TagsAuditEntry, tx?: TagsTx) {
    if (!tx) throw Error('tags_audit_transaction_required');
    this.stage(tx, [
      {
        sql: `INSERT INTO tags_audit_log(id,tenant_id,actor_user_id,action,resource_id,payload,created_at)
      VALUES (?,?,?,?,?,?,?)`,
        params: [
          newEntityId(),
          entry.tenantId,
          entry.actorUserId,
          entry.action,
          entry.resourceId,
          JSON.stringify(entry.payload),
          entry.at.toISOString()
        ]
      }
    ]);
  }
  async usageByIds(ids: readonly string[]): Promise<TagUsageSnapshot> {
    if (!ids.length) return { counts: new Map(), sources: [], unavailable: [] };
    const rows = (
      await this.database.query(
        `SELECT tags.value AS id,count(DISTINCT m.id) AS n
      FROM json_each(?) tags JOIN model_catalog_entries m ON m.entity='model' AND m.deleted=0
      AND (EXISTS(SELECT 1 FROM json_each(m.record,'$.modelTypes') j WHERE j.value=tags.value)
        OR EXISTS(SELECT 1 FROM json_each(m.record,'$.modelFeatures') j WHERE j.value=tags.value)) GROUP BY tags.value`,
        [JSON.stringify(ids)]
      )
    ).rows;
    return {
      counts: new Map(rows.map((row) => [String(row.id), Number(row.n)])),
      sources: ['models'],
      unavailable: ['agents']
    };
  }
}
