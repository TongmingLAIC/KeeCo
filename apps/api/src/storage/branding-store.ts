import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  BrandingError,
  defaultProfile,
  normalizeHostname,
  type Asset,
  type AssetMetadata,
  type AssetSlot,
  type BrandingAuditEntry,
  type BrandingAuditWriter,
  type BrandingHostResolver,
  type BrandingStore,
  type BrandingTransactor,
  type BrandingTx,
  type Profile,
  type UpdateProfileCommand
} from '@keeco/branding';

export const brandingProfilesTable = defineTable({
  name: 'platform_branding_profiles',
  columns: {
    host_id: { type: 'text', primaryKey: true },
    profile_key: { type: 'text' },
    company_name: { type: 'text' },
    company_short_name: { type: 'text' },
    product_name: { type: 'text' },
    product_short_name: { type: 'text' },
    login_card_subtitle: { type: 'text' },
    login_story_lines: { type: 'json' },
    admin_title: { type: 'text' },
    app_title: { type: 'text' },
    default_locale: { type: 'text' },
    theme_color: { type: 'text' },
    copyright_text: { type: 'text' },
    support_email: { type: 'text' },
    support_url: { type: 'text' },
    privacy_url: { type: 'text' },
    terms_url: { type: 'text' },
    icp_number: { type: 'text' },
    updated_by: { type: 'text', nullable: true },
    revision: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

export const brandingAssetsTable = defineTable({
  name: 'platform_branding_assets',
  columns: {
    host_id: { type: 'text' },
    slot: { type: 'text' },
    content_type: { type: 'text' },
    content: { type: 'blob' },
    sha256: { type: 'text' },
    byte_size: { type: 'integer' },
    revision: { type: 'integer' },
    updated_by: { type: 'text', nullable: true },
    updated_at: { type: 'timestamp' }
  },
  unique: [['host_id', 'slot']]
});

export const brandingAuditLogTable = defineTable({
  name: 'branding_audit_log',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    actor_user_id: { type: 'text' },
    action: { type: 'text' },
    resource_type: { type: 'text' },
    resource_id: { type: 'text' },
    ip_address: { type: 'text' },
    user_agent: { type: 'text' },
    payload: { type: 'json' },
    created_at: { type: 'timestamp' }
  }
});

const PROFILE_FIELDS = [
  ['company_name', 'companyName'],
  ['company_short_name', 'companyShortName'],
  ['product_name', 'productName'],
  ['product_short_name', 'productShortName'],
  ['login_card_subtitle', 'loginCardSubtitle'],
  ['login_story_lines', 'loginStoryLines'],
  ['admin_title', 'adminTitle'],
  ['app_title', 'appTitle'],
  ['default_locale', 'defaultLocale'],
  ['theme_color', 'themeColor'],
  ['copyright_text', 'copyrightText'],
  ['support_email', 'supportEmail'],
  ['support_url', 'supportUrl'],
  ['privacy_url', 'privacyUrl'],
  ['terms_url', 'termsUrl'],
  ['icp_number', 'icpNumber']
] as const satisfies readonly (readonly [string, keyof UpdateProfileCommand])[];

const PROFILE_COLUMNS = `profile_key, ${PROFILE_FIELDS.map(([column]) => column).join(', ')}, revision, updated_at`;
const ASSET_METADATA_COLUMNS = 'slot, content_type, byte_size, revision, updated_at';

const profileValues = (command: UpdateProfileCommand): EngineValue[] =>
  PROFILE_FIELDS.map(([, field]) =>
    field === 'loginStoryLines' ? JSON.stringify(command[field]) : command[field]
  );

const missing = (asset: boolean) =>
  new BrandingError(
    'not_found',
    asset ? 'branding_asset_not_found' : 'branding_profile_not_found',
    asset ? 'Branding asset not found.' : 'Branding profile not found.'
  );

const corrupt = (what: string) =>
  new BrandingError('internal', 'branding_unavailable', `Stored branding ${what} is corrupt.`);

const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

const metadataOf = (row: Record<string, EngineValue>): AssetMetadata => ({
  slot: String(row['slot']) as AssetSlot,
  contentType: String(row['content_type']),
  byteSize: Number(row['byte_size']),
  revision: Number(row['revision']),
  updatedAt: new Date(String(row['updated_at']))
});

const updater = (actorId: string): string | null => (actorId.trim() === '' ? null : actorId);

class BrandingTransaction implements BrandingTx {
  readonly brandingTx = 'branding-tx';
  constructor(
    readonly engine: StorageEngine,
    readonly tx: StorageTransaction
  ) {}
}

/** Branding profiles, assets and their audit on every host; the host supplies the engine. */
export class SqlBranding
  implements BrandingStore, BrandingTransactor, BrandingAuditWriter, BrandingHostResolver
{
  constructor(private readonly engine: StorageEngine) {}

  private executor(tx: BrandingTx | undefined): Pick<StorageTransaction, 'query'> {
    if (tx === undefined) return this.engine;
    return this.transaction(tx);
  }

  private transaction(tx: BrandingTx): StorageTransaction {
    if (!(tx instanceof BrandingTransaction) || tx.engine !== this.engine)
      throw new Error('foreign_branding_transaction');
    return tx.tx;
  }

  /** Every write of `work` and its audit commit together, or none do. */
  within<T>(work: (tx: BrandingTx) => Promise<T>): Promise<T> {
    return this.engine.transact((tx) => work(new BrandingTransaction(this.engine, tx)));
  }

  async getProfile(hostId: string, tx?: BrandingTx): Promise<Profile> {
    const db = this.executor(tx);
    const row = (
      await db.query(
        `SELECT ${PROFILE_COLUMNS} FROM platform_branding_profiles WHERE host_id = ?`,
        [hostId]
      )
    ).rows[0];
    if (!row) throw missing(false);
    return this.profileOf(db, hostId, row);
  }

  async updateProfile(
    hostId: string,
    command: UpdateProfileCommand,
    actorId: string,
    tx?: BrandingTx
  ): Promise<Profile> {
    if (!tx) return this.within((scope) => this.updateProfile(hostId, command, actorId, scope));
    const db = this.transaction(tx);
    const row = (
      await db.query(
        `UPDATE platform_branding_profiles
            SET ${PROFILE_FIELDS.map(([column]) => `${column} = ?`).join(', ')},
                revision = revision + 1, updated_by = ?, updated_at = ?
          WHERE host_id = ?
         RETURNING ${PROFILE_COLUMNS}`,
        [...profileValues(command), updater(actorId), new Date().toISOString(), hostId]
      )
    ).rows[0];
    if (!row) throw missing(false);
    return this.profileOf(db, hostId, row);
  }

  async getAsset(hostId: string, slot: AssetSlot, tx?: BrandingTx): Promise<Asset> {
    const row = (
      await this.executor(tx).query(
        `SELECT ${ASSET_METADATA_COLUMNS}, content, sha256 FROM platform_branding_assets
          WHERE host_id = ? AND slot = ?`,
        [hostId, slot]
      )
    ).rows[0];
    if (!row) throw missing(true);
    const stored = row['content'];
    if (!(stored instanceof Uint8Array)) throw corrupt('asset');
    const content = new Uint8Array(stored);
    const metadata = metadataOf(row);
    if (content.byteLength !== metadata.byteSize || sha256(content) !== row['sha256'])
      throw corrupt('asset');
    return { ...metadata, content, sha256: String(row['sha256']) };
  }

  async putAsset(
    hostId: string,
    asset: Asset,
    actorId: string,
    tx?: BrandingTx
  ): Promise<AssetMetadata> {
    if (!tx) return this.within((scope) => this.putAsset(hostId, asset, actorId, scope));
    const db = this.transaction(tx);
    // An asset lands only on a host that still exists when the write commits.
    await db
      .guard([
        { sql: 'SELECT id FROM platform_login_hosts WHERE id = ?', params: [hostId], expectRows: 1 }
      ])
      .catch((error: unknown) => {
        if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
          throw new BrandingError(
            'conflict',
            'branding_host_unavailable',
            'Branding host does not exist.'
          );
        throw error;
      });
    const row = (
      await db.query(
        `INSERT INTO platform_branding_assets
           (host_id, slot, content_type, content, sha256, byte_size, revision, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT (host_id, slot) DO UPDATE SET
           content_type = excluded.content_type,
           content = excluded.content,
           sha256 = excluded.sha256,
           byte_size = excluded.byte_size,
           revision = platform_branding_assets.revision + 1,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at
         RETURNING ${ASSET_METADATA_COLUMNS}`,
        [
          hostId,
          asset.slot,
          asset.contentType,
          asset.content,
          asset.sha256,
          asset.byteSize,
          updater(actorId),
          new Date().toISOString()
        ]
      )
    ).rows[0]!;
    return metadataOf(row);
  }

  async deleteAsset(hostId: string, slot: AssetSlot, tx?: BrandingTx): Promise<void> {
    if (!tx) return this.within((scope) => this.deleteAsset(hostId, slot, scope));
    const result = await this.transaction(tx).query(
      'DELETE FROM platform_branding_assets WHERE host_id = ? AND slot = ?',
      [hostId, slot]
    );
    if (result.changes === 0) throw missing(true);
  }

  /** An audit record exists only as part of the write it records. */
  async record(entry: BrandingAuditEntry, tx?: BrandingTx): Promise<void> {
    if (!tx) throw new Error('branding_audit_transaction_required');
    await this.transaction(tx).query(
      `INSERT INTO branding_audit_log
         (id, tenant_id, actor_user_id, action, resource_type, resource_id, ip_address, user_agent, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newEntityId(),
        entry.tenantId,
        entry.actorUserId,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        entry.ipAddress,
        entry.userAgent,
        JSON.stringify(entry.payload),
        entry.at.toISOString()
      ]
    );
  }

  async resolveHost(hostname: string): Promise<{ hostId: string }> {
    const normalized = normalizeHostname(hostname);
    if (normalized !== '') {
      const named = (
        await this.engine.query('SELECT id FROM platform_login_hosts WHERE hostname = ?', [
          normalized
        ])
      ).rows[0];
      if (named) return { hostId: String(named['id']) };
    }
    const fallback = (
      await this.engine.query('SELECT id FROM platform_login_hosts WHERE is_default LIMIT 1')
    ).rows[0];
    if (!fallback)
      throw new BrandingError(
        'unavailable',
        'branding_host_unavailable',
        'No default login host is configured.'
      );
    return { hostId: String(fallback['id']) };
  }

  private async profileOf(
    db: Pick<StorageTransaction, 'query'>,
    hostId: string,
    row: Record<string, EngineValue>
  ): Promise<Profile> {
    let lines: unknown;
    try {
      lines = JSON.parse(String(row['login_story_lines']));
    } catch {
      throw corrupt('profile');
    }
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string'))
      throw corrupt('profile');
    const assets: Profile['assets'] = {};
    for (const asset of (
      await db.query(
        `SELECT ${ASSET_METADATA_COLUMNS} FROM platform_branding_assets WHERE host_id = ? ORDER BY slot`,
        [hostId]
      )
    ).rows) {
      const metadata = metadataOf(asset);
      assets[metadata.slot] = metadata;
    }
    return {
      profileKey: String(row['profile_key']),
      ...(Object.fromEntries(
        PROFILE_FIELDS.map(([column, field]) => [field, String(row[column])])
      ) as Omit<UpdateProfileCommand, 'loginStoryLines'>),
      loginStoryLines: lines as string[],
      revision: Number(row['revision']),
      assets,
      updatedAt: new Date(String(row['updated_at']))
    };
  }
}

/**
 * The neutral profile a new login host starts from on SQLite; the Web host's
 * schema seeds it with a trigger.
 */
export function brandingProfileSeed(hostId: string): EngineStatement {
  const profile = defaultProfile();
  const now = new Date().toISOString();
  return {
    sql: `INSERT INTO platform_branding_profiles
            (host_id, ${PROFILE_COLUMNS}, updated_by, created_at)
          VALUES (?, ?, ${PROFILE_FIELDS.map(() => '?').join(', ')}, 1, ?, NULL, ?)
          ON CONFLICT (host_id) DO NOTHING`,
    params: [hostId, profile.profileKey, ...profileValues(profile), now, now]
  };
}

/** A SQLite host creates the branding schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteBranding(database: SqliteDatabase): Promise<SqlBranding> {
  await applyDomainMigrations(database, 'platform-branding', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE platform_branding_profiles(host_id TEXT PRIMARY KEY REFERENCES platform_login_hosts(id),
        revision INTEGER NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)))`
        },
        {
          sql: `CREATE TABLE platform_branding_assets(host_id TEXT NOT NULL REFERENCES platform_login_hosts(id),slot TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,metadata TEXT NOT NULL CHECK(json_valid(metadata)),sha256 TEXT NOT NULL,PRIMARY KEY(host_id,slot))`
        },
        {
          sql: `CREATE TABLE branding_asset_chunks(snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,bytes TEXT NOT NULL,
        PRIMARY KEY(snapshot_id,ordinal))`
        },
        {
          sql: `CREATE TABLE branding_audit_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,actor_user_id TEXT NOT NULL,
        action TEXT NOT NULL,resource_type TEXT NOT NULL,resource_id TEXT NOT NULL,ip_address TEXT NOT NULL,user_agent TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL)`
        }
      ]
    },
    {
      version: 2,
      statements: [
        { sql: 'ALTER TABLE branding_audit_log ADD COLUMN id TEXT' },
        {
          sql: 'CREATE UNIQUE INDEX branding_audit_log_identity ON branding_audit_log(id) WHERE id IS NOT NULL'
        }
      ]
    },
    {
      version: 3,
      statements: [
        {
          sql: `CREATE TABLE platform_branding_profiles_next(host_id TEXT PRIMARY KEY REFERENCES platform_login_hosts(id),
            profile_key TEXT NOT NULL,company_name TEXT NOT NULL,company_short_name TEXT NOT NULL,
            product_name TEXT NOT NULL,product_short_name TEXT NOT NULL,login_card_subtitle TEXT NOT NULL,
            login_story_lines TEXT NOT NULL CHECK(json_valid(login_story_lines)),admin_title TEXT NOT NULL,
            app_title TEXT NOT NULL,default_locale TEXT NOT NULL,theme_color TEXT NOT NULL,
            copyright_text TEXT NOT NULL,support_email TEXT NOT NULL,support_url TEXT NOT NULL,
            privacy_url TEXT NOT NULL,terms_url TEXT NOT NULL,icp_number TEXT NOT NULL,updated_by TEXT,
            revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO platform_branding_profiles_next(host_id,profile_key,company_name,
            company_short_name,product_name,product_short_name,login_card_subtitle,login_story_lines,
            admin_title,app_title,default_locale,theme_color,copyright_text,support_email,support_url,
            privacy_url,terms_url,icp_number,updated_by,revision,created_at,updated_at)
            SELECT host_id,COALESCE(json_extract(record,'$.profileKey'),'platform-default'),
              COALESCE(json_extract(record,'$.companyName'),''),
              COALESCE(json_extract(record,'$.companyShortName'),''),
              COALESCE(json_extract(record,'$.productName'),''),
              COALESCE(json_extract(record,'$.productShortName'),''),
              COALESCE(json_extract(record,'$.loginCardSubtitle'),''),
              COALESCE(json_extract(record,'$.loginStoryLines'),'[]'),
              COALESCE(json_extract(record,'$.adminTitle'),''),
              COALESCE(json_extract(record,'$.appTitle'),''),
              COALESCE(json_extract(record,'$.defaultLocale'),'zh-CN'),
              COALESCE(json_extract(record,'$.themeColor'),'#7C3AED'),
              COALESCE(json_extract(record,'$.copyrightText'),''),
              COALESCE(json_extract(record,'$.supportEmail'),''),
              COALESCE(json_extract(record,'$.supportUrl'),''),
              COALESCE(json_extract(record,'$.privacyUrl'),''),
              COALESCE(json_extract(record,'$.termsUrl'),''),
              COALESCE(json_extract(record,'$.icpNumber'),''),
              NULL,revision,
              COALESCE(json_extract(record,'$.updatedAt'),'1970-01-01T00:00:00.000Z'),
              COALESCE(json_extract(record,'$.updatedAt'),'1970-01-01T00:00:00.000Z')
            FROM platform_branding_profiles`
        },
        { sql: 'DROP TABLE platform_branding_profiles' },
        {
          sql: 'ALTER TABLE platform_branding_profiles_next RENAME TO platform_branding_profiles'
        },
        {
          sql: `CREATE TABLE branding_audit_log_next(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,
            actor_user_id TEXT NOT NULL,action TEXT NOT NULL,resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,ip_address TEXT NOT NULL,user_agent TEXT NOT NULL,
            payload TEXT NOT NULL,created_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO branding_audit_log_next
            SELECT COALESCE(id,lower(substr(printf('%012x',CAST(COALESCE((julianday(created_at)-2440587.5)*86400000,0) AS INTEGER)),1,8)||'-'||
              substr(printf('%012x',CAST(COALESCE((julianday(created_at)-2440587.5)*86400000,0) AS INTEGER)),9,4)||'-7'||
              substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',1+abs(random()%4),1)||
              substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)))),tenant_id,actor_user_id,action,resource_type,
              resource_id,ip_address,user_agent,payload,created_at
            FROM branding_audit_log ORDER BY seq`
        },
        { sql: 'DROP TABLE branding_audit_log' },
        { sql: 'ALTER TABLE branding_audit_log_next RENAME TO branding_audit_log' },
        {
          sql: 'ALTER TABLE platform_branding_assets RENAME TO platform_branding_asset_snapshots'
        },
        {
          sql: `CREATE TABLE platform_branding_assets(host_id TEXT NOT NULL REFERENCES platform_login_hosts(id),
            slot TEXT NOT NULL,content_type TEXT NOT NULL,content BLOB NOT NULL,sha256 TEXT NOT NULL,
            byte_size INTEGER NOT NULL,revision INTEGER NOT NULL,updated_by TEXT,updated_at TEXT NOT NULL,
            PRIMARY KEY(host_id,slot))`
        }
      ],
      rebuild: true
    }
  ]);
  const engine = sqliteEngine(database);
  await database.coordinate('platform-branding', async () => {
    if (await adoptAssetSnapshots(engine))
      await applyDomainMigrations(database, 'platform-branding-snapshots', [
        {
          version: 1,
          statements: [
            { sql: 'DROP TABLE platform_branding_asset_snapshots' },
            { sql: 'DROP TABLE branding_asset_chunks' }
          ]
        }
      ]);
    const hosts = await engine.query(
      'SELECT id FROM platform_login_hosts WHERE id NOT IN (SELECT host_id FROM platform_branding_profiles)'
    );
    if (hosts.rows.length)
      await engine.transaction(hosts.rows.map((host) => brandingProfileSeed(String(host['id']))));
  });
  return new SqlBranding(engine);
}

/**
 * Moves each published chunked asset into its row. A snapshot whose bytes do
 * not match its digest stays where it is, as unreadable as it was; the
 * snapshot tables are dropped only once nothing is left in them.
 */
async function adoptAssetSnapshots(engine: StorageEngine): Promise<boolean> {
  const exists = await engine.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'platform_branding_asset_snapshots'"
  );
  if (!exists.rows.length) return false;
  const snapshots = await engine.query(
    'SELECT host_id, slot, snapshot_id, metadata, sha256 FROM platform_branding_asset_snapshots'
  );
  let kept = 0;
  for (const snapshot of snapshots.rows) {
    const [hostId, slot, snapshotId, digest] = ['host_id', 'slot', 'snapshot_id', 'sha256'].map(
      (column) => String(snapshot[column])
    ) as [string, string, string, string];
    const chunks = await engine.query(
      'SELECT bytes FROM branding_asset_chunks WHERE snapshot_id = ? ORDER BY ordinal',
      [snapshotId]
    );
    const content = new Uint8Array(
      Buffer.concat(chunks.rows.map((chunk) => Buffer.from(String(chunk['bytes']), 'base64')))
    );
    const metadata = JSON.parse(String(snapshot['metadata'])) as Record<string, unknown>;
    if (content.byteLength !== Number(metadata['byteSize']) || sha256(content) !== digest) {
      kept += 1;
      continue;
    }
    await engine.transaction([
      {
        sql: `INSERT INTO platform_branding_assets
                (host_id, slot, content_type, content, sha256, byte_size, revision, updated_by, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        params: [
          hostId,
          slot,
          String(metadata['contentType']),
          content,
          digest,
          content.byteLength,
          Number(metadata['revision']),
          new Date(String(metadata['updatedAt'])).toISOString()
        ]
      },
      {
        sql: 'DELETE FROM platform_branding_asset_snapshots WHERE host_id = ? AND slot = ? AND snapshot_id = ?',
        params: [hostId, slot, snapshotId],
        expectRows: 1
      },
      {
        sql: 'DELETE FROM branding_asset_chunks WHERE snapshot_id = ?',
        params: [snapshotId]
      }
    ]);
  }
  return kept === 0;
}
