import { mergeAssetLocalization, type AssetI18n } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  TagsError,
  type CreateCommand,
  type ListQuery,
  type ListResult,
  type SortKey,
  type Tag,
  type TagStore,
  type TagUsageReader,
  type TagUsageSnapshot,
  type TagsAuditEntry,
  type TagsAuditWriter,
  type TagsTransactor,
  type TagsTx,
  type UpdateCommand,
  SqlTagUsageReader
} from '@keeco/tags';

export const globalTagsTable = defineTable({
  name: 'global_tags',
  columns: {
    id: { type: 'text', primaryKey: true },
    label: { type: 'json' },
    icon_key: { type: 'text' },
    avatar_url: { type: 'text' },
    badge: { type: 'text' },
    color_theme: { type: 'text' },
    color_hex: { type: 'text' },
    type: { type: 'text' },
    description: { type: 'json' },
    status: { type: 'text' },
    sort_order: { type: 'integer' },
    i18n: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

export const tagsAuditLogTable = defineTable({
  name: 'tags_audit_log',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    actor_user_id: { type: 'text' },
    action: { type: 'text' },
    resource_id: { type: 'text' },
    payload: { type: 'json' },
    created_at: { type: 'timestamp' }
  }
});

const DEFAULT_I18N: AssetI18n = { defaultLocale: 'zh-CN', translations: {} };

// PostgreSQL returns a jsonb string scalar already parsed; the cast keeps every column JSON text.
const COLUMNS = `id, CAST(label AS TEXT) AS label, icon_key, avatar_url, badge, color_theme,
  color_hex, type, CAST(description AS TEXT) AS description, status, sort_order,
  CAST(i18n AS TEXT) AS i18n, created_at, updated_at`;

const ORDER: Record<Exclude<SortKey, 'usage_count'>, string> = {
  sort_order: 'sort_order',
  label: 'label',
  type: 'type',
  status: 'status',
  updated_at: 'updated_at'
};

const SEARCHED = [
  'CAST(label AS TEXT)',
  'badge',
  'type',
  'CAST(description AS TEXT)',
  'CAST(i18n AS TEXT)'
];

const notFound = () => new TagsError('not_found', 'tag_not_found', 'Tag does not exist.');

const toTag = (row: Record<string, EngineValue>): Tag => ({
  id: String(row['id']),
  i18n: JSON.parse(String(row['i18n'])) as AssetI18n,
  label: JSON.parse(String(row['label'])) as string,
  iconKey: String(row['icon_key']),
  avatarUrl: String(row['avatar_url']),
  badge: String(row['badge']),
  colorTheme: String(row['color_theme']),
  colorHex: String(row['color_hex']),
  type: String(row['type']),
  description: JSON.parse(String(row['description'])) as string,
  status: String(row['status']) as Tag['status'],
  sortOrder: Number(row['sort_order']),
  usageCount: 0,
  createdAt: new Date(String(row['created_at'])),
  updatedAt: new Date(String(row['updated_at']))
});

function filter(query: ListQuery): { where: string; params: EngineValue[] } {
  const optional = (value: string | undefined): EngineValue =>
    value === undefined || value === '' ? null : value;
  const search = optional(query.search);
  return {
    where: `(CAST(? AS TEXT) IS NULL OR type = ?)
      AND (CAST(? AS TEXT) IS NULL OR status = ?)
      AND (CAST(? AS TEXT) IS NULL OR id = ?)
      AND (CAST(? AS TEXT) IS NULL OR ${SEARCHED.map(
        (column) => `lower(${column}) LIKE '%' || lower(CAST(? AS TEXT)) || '%'`
      ).join(' OR ')})`,
    params: [
      optional(query.type),
      optional(query.type),
      optional(query.status),
      optional(query.status),
      optional(query.id),
      optional(query.id),
      search,
      ...SEARCHED.map(() => search)
    ]
  };
}

const counted = (snapshot: TagUsageSnapshot, tags: Tag[]): Tag[] =>
  tags.map((tag) => ({ ...tag, usageCount: snapshot.counts.get(tag.id) ?? 0 }));

const listResult = (items: Tag[], total: number, snapshot: TagUsageSnapshot): ListResult => ({
  items,
  total,
  ...(snapshot.unavailable.length ? { usageUnavailable: snapshot.unavailable } : {})
});

class TagTransaction implements TagsTx {
  readonly tagsTx = 'tags-tx';
  constructor(
    readonly engine: StorageEngine,
    readonly tx: StorageTransaction
  ) {}
}

/** The global tag catalog and its audit on every host; usage comes from the model and agent catalogs. */
export class SqlTags implements TagStore, TagsTransactor, TagsAuditWriter {
  constructor(
    private readonly engine: StorageEngine,
    readonly usage: TagUsageReader
  ) {}

  private executor(tx: TagsTx | undefined): Pick<StorageTransaction, 'query'> {
    return tx === undefined ? this.engine : this.transaction(tx);
  }

  private transaction(tx: TagsTx): StorageTransaction {
    if (!(tx instanceof TagTransaction) || tx.engine !== this.engine)
      throw new Error('foreign_tags_transaction');
    return tx.tx;
  }

  /** Every write of `work` and its audit commit together, or none do. */
  within<T>(work: (tx: TagsTx) => Promise<T>): Promise<T> {
    return this.engine.transact((tx) => work(new TagTransaction(this.engine, tx)));
  }

  async list(query: ListQuery): Promise<ListResult> {
    const direction = { asc: 'ASC', desc: 'DESC' }[query.order];
    if (!direction) throw new Error('invalid_tags_order');
    const { where, params } = filter(query);
    if (query.sort === 'usage_count') {
      // Usage lives in other catalogs, so the whole filtered set is ordered here.
      const tags = (
        await this.engine.query(
          `SELECT ${COLUMNS} FROM global_tags WHERE ${where} ORDER BY label ASC, id ASC`,
          params
        )
      ).rows.map(toTag);
      const snapshot = await this.usage.usageByIds(tags.map((tag) => tag.id));
      const sign = direction === 'ASC' ? 1 : -1;
      const ordered = counted(snapshot, tags).sort((a, b) => sign * (a.usageCount - b.usageCount));
      return listResult(
        ordered.slice(query.offset, query.offset + query.pageSize),
        ordered.length,
        snapshot
      );
    }
    const column = ORDER[query.sort];
    if (!column) throw new Error('invalid_tags_order');
    const [total, page] = await this.engine.transaction([
      { sql: `SELECT COUNT(*) AS n FROM global_tags WHERE ${where}`, params },
      {
        sql: `SELECT ${COLUMNS} FROM global_tags WHERE ${where}
          ORDER BY ${column} ${direction}${column === 'label' ? '' : ', label ASC'}, id ASC
          LIMIT ? OFFSET ?`,
        params: [...params, query.pageSize, query.offset]
      }
    ]);
    const tags = page!.rows.map(toTag);
    const snapshot = await this.usage.usageByIds(tags.map((tag) => tag.id));
    return listResult(counted(snapshot, tags), Number(total!.rows[0]!['n']), snapshot);
  }

  async listByIds(ids: readonly string[], tx?: TagsTx): Promise<Tag[]> {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const result = await this.executor(tx).query(
      `SELECT ${COLUMNS} FROM global_tags
       WHERE status = 'active' AND id IN (${unique.map(() => '?').join(', ')})
       ORDER BY sort_order ASC, label ASC, id ASC`,
      unique
    );
    return result.rows.map(toTag);
  }

  async create(command: CreateCommand, tx?: TagsTx): Promise<Tag> {
    if (!tx) return this.within((scope) => this.create(command, scope));
    const now = new Date();
    const tag: Tag = {
      ...command,
      id: newEntityId(),
      i18n: command.i18n ?? DEFAULT_I18N,
      status: command.status as Tag['status'],
      usageCount: 0,
      createdAt: now,
      updatedAt: now
    };
    await this.transaction(tx).query(
      `INSERT INTO global_tags
         (id, label, icon_key, avatar_url, badge, color_theme, color_hex, type, description,
          status, sort_order, i18n, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tag.id, ...this.values(tag), now.toISOString()]
    );
    return tag;
  }

  async update(id: string, command: UpdateCommand, tx?: TagsTx): Promise<Tag> {
    if (!tx) return this.within((scope) => this.update(id, command, scope));
    const db = this.transaction(tx);
    // The row is written first so that no other writer changes it between the read and the write.
    const held = await db.query('UPDATE global_tags SET updated_at = updated_at WHERE id = ?', [
      id
    ]);
    if (!held.changes) throw notFound();
    const row = (await db.query(`SELECT ${COLUMNS} FROM global_tags WHERE id = ?`, [id])).rows[0];
    if (!row) throw notFound();
    const existing = toTag(row);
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
    await db.query(
      `UPDATE global_tags SET label = ?, icon_key = ?, avatar_url = ?, badge = ?, color_theme = ?,
         color_hex = ?, type = ?, description = ?, status = ?, sort_order = ?, i18n = ?, updated_at = ?
       WHERE id = ?`,
      [...this.values(tag).slice(0, -1), tag.updatedAt.toISOString(), id]
    );
    return tag;
  }

  async delete(id: string, tx?: TagsTx): Promise<void> {
    const result = await this.executor(tx).query('DELETE FROM global_tags WHERE id = ?', [id]);
    if (!result.changes) throw notFound();
  }

  /** An audit record exists only as part of the write it records. */
  async record(entry: TagsAuditEntry, tx?: TagsTx): Promise<void> {
    if (!tx) throw new Error('tags_audit_transaction_required');
    await this.transaction(tx).query(
      `INSERT INTO tags_audit_log
         (id, tenant_id, actor_user_id, action, resource_id, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        newEntityId(),
        entry.tenantId,
        entry.actorUserId,
        entry.action,
        entry.resourceId,
        JSON.stringify(entry.payload),
        entry.at.toISOString()
      ]
    );
  }

  /** label through created_at, in the column order of the writes above. */
  private values(tag: Tag): EngineValue[] {
    return [
      JSON.stringify(tag.label),
      tag.iconKey,
      tag.avatarUrl,
      tag.badge,
      tag.colorTheme,
      tag.colorHex,
      tag.type,
      JSON.stringify(tag.description),
      tag.status,
      tag.sortOrder,
      JSON.stringify(tag.i18n ?? DEFAULT_I18N),
      tag.createdAt.toISOString()
    ];
  }
}

const fromRecord = (field: string, fallback: string) =>
  `COALESCE(json_extract(record,'$.${field}'),${fallback})`;

/** A SQLite host creates the tag schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteTags(database: SqliteDatabase): Promise<SqlTags> {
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
    },
    {
      version: 3,
      statements: [
        {
          sql: `CREATE TABLE global_tags_next(id TEXT PRIMARY KEY,label TEXT NOT NULL CHECK(json_valid(label)),
            icon_key TEXT NOT NULL,avatar_url TEXT NOT NULL,badge TEXT NOT NULL,color_theme TEXT NOT NULL,
            color_hex TEXT NOT NULL,type TEXT NOT NULL,description TEXT NOT NULL CHECK(json_valid(description)),
            status TEXT NOT NULL,sort_order INTEGER NOT NULL,i18n TEXT NOT NULL CHECK(json_valid(i18n)),
            created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO global_tags_next
            SELECT id,json_quote(${fromRecord('label', "''")}),${fromRecord('iconKey', "''")},
              ${fromRecord('avatarUrl', "''")},${fromRecord('badge', "''")},
              ${fromRecord('colorTheme', "'system'")},${fromRecord('colorHex', "''")},
              ${fromRecord('type', "'general'")},json_quote(${fromRecord('description', "''")}),
              ${fromRecord('status', "'active'")},${fromRecord('sortOrder', '0')},
              ${fromRecord('i18n', `'${JSON.stringify(DEFAULT_I18N)}'`)},
              ${fromRecord('createdAt', "'1970-01-01T00:00:00.000Z'")},
              ${fromRecord('updatedAt', "'1970-01-01T00:00:00.000Z'")}
            FROM global_tags`
        },
        { sql: 'DROP TABLE global_tags' },
        { sql: 'ALTER TABLE global_tags_next RENAME TO global_tags' },
        {
          sql: `CREATE TABLE tags_audit_log_next(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,
            actor_user_id TEXT NOT NULL,action TEXT NOT NULL,resource_id TEXT NOT NULL,
            payload TEXT NOT NULL,created_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO tags_audit_log_next
            SELECT COALESCE(id,lower(substr(printf('%012x',CAST(COALESCE((julianday(created_at)-2440587.5)*86400000,0) AS INTEGER)),1,8)||'-'||
              substr(printf('%012x',CAST(COALESCE((julianday(created_at)-2440587.5)*86400000,0) AS INTEGER)),9,4)||'-7'||
              substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',1+abs(random()%4),1)||
              substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)))),tenant_id,actor_user_id,action,
              resource_id,payload,created_at
            FROM tags_audit_log ORDER BY seq`
        },
        { sql: 'DROP TABLE tags_audit_log' },
        { sql: 'ALTER TABLE tags_audit_log_next RENAME TO tags_audit_log' }
      ],
      rebuild: true
    }
  ]);
  const engine = sqliteEngine(database);
  return new SqlTags(engine, new SqlTagUsageReader(engine));
}
